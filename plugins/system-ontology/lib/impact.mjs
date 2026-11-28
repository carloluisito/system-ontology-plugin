import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { snapshotSummary } from './cache.mjs';
import { diffContract, rollup } from './diff/index.mjs';
import { classifyLibPathEdit } from './diff/libapi.mjs';
import { git, readFileAtRef } from './git.mjs';
import { consumerRow } from './graph.mjs';
import { matchGlob, toPosix } from './paths.mjs';
import { pendingPaths, readPending } from './pending.mjs';

const asArray = (v) => (Array.isArray(v) ? v : []);

/**
 * @typedef {Object} ImpactReport
 * @property {string} contractId `library:<id>` for a public-path edit in a library that has no api file.
 * @property {string} kind
 * @property {string} policy
 * @property {'breaking'|'additive'|'neutral'|'unknown'} classification
 * @property {import('./diff/index.mjs').Change[]} changes
 * @property {{repo: string, service?: string, team: string|null}[]} consumers Consumers the change affects; `team` is the owning team's handle.
 * @property {{repo: string, service?: string, team: string|null}[]} allConsumers Every consumer of the contract, affected or not.
 * @property {true} [proposed] The diff used a blocked edit's proposed text; the file on disk is unchanged.
 * @property {{commit: string|null, ageDays: number|null, stale: boolean, fetchErrors: number}} snapshot
 * @property {string[]} sources Repo-relative files that were diffed.
 * @property {string} [error]
 */

function readWorking(repoRoot, relPath) {
  try {
    return readFileSync(join(repoRoot, relPath), 'utf8');
  } catch {
    return null;
  }
}

function libraryForPublicPath(ctx, relPath) {
  const libraries = asArray(ctx.snapshot.repos?.[ctx.repoId]?.libraries);
  return libraries.find((l) => asArray(l.publicPaths).some((glob) => matchGlob(glob, relPath))) ?? null;
}

function workingText(ctx, relPath) {
  const pending = readPending(ctx.repoRoot, relPath);
  return pending === null ? { text: readWorking(ctx.repoRoot, relPath), proposed: false } : { text: pending, proposed: true };
}

function analyzeFile(ctx, relPath, { newText, oldText: given, base = 'HEAD' } = {}) {
  const contract = ctx.index.contractForSource(ctx.repoId, relPath);
  if (contract) {
    const target = { id: contract.id, kind: contract.kind };
    const before = given === undefined ? readFileAtRef(ctx.repoRoot, base, relPath) : { status: given === null ? 'missing' : 'ok', text: given };
    if (before.status === 'error') return { target, relPath, diff: { classification: 'unknown', changes: [], error: 'could not read base version' } };
    const { text, proposed } = newText === undefined ? workingText(ctx, relPath) : { text: newText, proposed: false };
    const oldText = before.status === 'ok' ? before.text : null;
    return { target, relPath, proposed, diff: diffContract(contract, { oldText, newText: text, relPath }) };
  }
  const library = libraryForPublicPath(ctx, relPath);
  if (library && !library.apiFile) {
    return { target: { id: `library:${library.id}`, kind: 'lib-api', libraryId: library.id }, relPath, diff: classifyLibPathEdit() };
  }
  return null;
}

function mergeDiffs(diffs) {
  const changes = diffs.flatMap((d) => d.changes);
  const errors = [...new Set(diffs.map((d) => d.error).filter(Boolean))];
  const classification = diffs.some((d) => d.classification === 'unknown') ? 'unknown' : rollup(changes);
  return { classification, changes, ...(errors.length && { error: errors.join('; ') }) };
}

const affectedBy = (changes) => changes.filter((c) => c.change === 'breaking').flatMap((c) => c.affects);

function consumersFor(ctx, target, merged) {
  if (merged.classification !== 'breaking' && merged.classification !== 'unknown') return [];
  const list = target.libraryId
    ? ctx.index.dependentsOfLibrary(target.libraryId)
    : ctx.index.consumersOf(target.id, merged.classification === 'unknown' ? undefined : affectedBy(merged.changes));
  return list.map(consumerRow);
}

function allConsumersOf(ctx, target) {
  return (target.libraryId ? ctx.index.dependentsOfLibrary(target.libraryId) : ctx.index.consumersOf(target.id)).map(consumerRow);
}

function buildReport(ctx, target, analyses) {
  const merged = mergeDiffs(analyses.map((a) => a.diff));
  return {
    contractId: target.id,
    kind: target.kind,
    policy: ctx.index.policyFor(target.id),
    classification: merged.classification,
    changes: merged.changes,
    consumers: consumersFor(ctx, target, merged),
    allConsumers: allConsumersOf(ctx, target),
    snapshot: snapshotSummary(ctx),
    sources: analyses.map((a) => a.relPath),
    ...(analyses.some((a) => a.proposed) && { proposed: true }),
    ...(merged.error && { error: merged.error }),
  };
}

/**
 * Null when the file is not a contract source or a public path of a library without an api file.
 * `newText` replaces the on-disk content (null means the file is deleted). `oldText` replaces the
 * `HEAD` version as the baseline (null means the file did not exist), which avoids spawning git.
 * @returns {ImpactReport|null}
 */
export function impactForFile(ctx, relPath, options = {}) {
  if (!ctx?.snapshot) return null;
  const rel = toPosix(relPath);
  const analysis = analyzeFile(ctx, rel, options);
  return analysis ? buildReport(ctx, analysis.target, [analysis]) : null;
}

/** Diffs every source of a contract published by this repo; null when the contract is unknown or published elsewhere. */
export function impactForContract(ctx, contractId, { base = 'HEAD' } = {}) {
  if (!ctx?.snapshot) return null;
  const entry = ctx.index.contract(contractId);
  if (!entry || entry.repo !== ctx.repoId) return null;
  const analyses = asArray(entry.contract.sources).map((src) => analyzeFile(ctx, src, { base })).filter(Boolean);
  return analyses.length ? buildReport(ctx, analyses[0].target, analyses) : null;
}

export function changedFiles(repoRoot, warnings) {
  const lines = (what, args) => {
    const r = git(args, { cwd: repoRoot });
    if (!r.ok) warnings.push(`could not list ${what} files (git ${args[0]} failed)`);
    return r.ok ? r.stdout.split('\0').filter(Boolean) : [];
  };
  // --no-renames: a moved contract file must show as a deletion of the old path plus an addition.
  const tracked = lines('changed', ['diff', '--name-only', '--no-renames', '-z', 'HEAD']);
  const untracked = lines('untracked', ['ls-files', '--others', '--exclude-standard', '-z']);
  return [...new Set([...tracked, ...untracked].map(toPosix))].sort();
}

/** Changed files plus files with a blocked edit still pending. */
export function workingTreeFiles(repoRoot, warnings) {
  return [...new Set([...changedFiles(repoRoot, warnings), ...pendingPaths(repoRoot)])].sort();
}

/**
 * One report per contract (or library), merged across its changed sources. Problems listing the
 * changed files are pushed onto `options.warnings` so callers can tell "no changes" from "could not look".
 * @returns {ImpactReport[]}
 */
export function impactForWorkingTree(ctx, { warnings = [] } = {}) {
  if (!ctx?.snapshot) return [];
  const groups = new Map();
  for (const relPath of workingTreeFiles(ctx.repoRoot, warnings)) {
    const analysis = analyzeFile(ctx, relPath);
    if (!analysis) continue;
    if (!groups.has(analysis.target.id)) groups.set(analysis.target.id, { target: analysis.target, analyses: [] });
    groups.get(analysis.target.id).analyses.push(analysis);
  }
  return [...groups.values()].map(({ target, analyses }) => buildReport(ctx, target, analyses));
}
