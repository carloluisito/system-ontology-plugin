import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { git } from './git.mjs';
import { parseRepoUrl } from './hosts/common.mjs';
import { HostUnsupportedError, hostFor } from './hosts/index.mjs';
import { impactForWorkingTree, workingTreeFiles } from './impact.mjs';
import { readJson, sha256, stableJson } from './json.mjs';
import { findRepoRoot } from './paths.mjs';
import { where as whereFor } from './where.mjs';

const MAX_FILES = 20;
const MAX_FILE_BYTES = 1024 * 1024;
const MIN_TOKEN = 3;
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const uniqSorted = (xs) => [...new Set(xs)].sort(byText);
const quoted = (names) => names.map((n) => `\`${n}\``).join(', ');

/**
 * @typedef {Object} PlanStep
 * @property {number} n
 * @property {string} repo
 * @property {'canonical'|'publisher'|'consumer'} role
 * @property {string} action
 * @property {string[]} files
 * @property {object|null} team
 * @property {number[]} dependsOn
 * @property {string|null} contract Contract (or `library:<id>`) the step belongs to; null for a canonical-home step.
 */

function defaultRoot() {
  const cwd = process.cwd();
  return dirname(findRepoRoot(cwd) ?? cwd);
}

/**
 * Directory directly under a search root whose `.ontology/config.json` names `repoId`.
 * Never looks deeper than one level; unreadable directories are skipped.
 * @returns {string|null}
 */
export function findLocalRepo(repoId, { searchRoots } = {}) {
  const roots = searchRoots?.length ? searchRoots : [defaultRoot()];
  for (const root of roots) {
    let names;
    try {
      names = readdirSync(root).sort(byText);
    } catch {
      continue;
    }
    for (const name of names) {
      const dir = resolve(root, name);
      try {
        if (!statSync(dir).isDirectory()) continue;
      } catch {
        continue;
      }
      if (readJson(join(dir, '.ontology', 'config.json'), null)?.repoId === repoId) return dir;
    }
  }
  return null;
}

const rootsFor = (ctx, searchRoots) => searchRoots ?? [dirname(ctx.repoRoot)];

function localPath(ctx, repoId, searchRoots) {
  return repoId === ctx.repoId ? ctx.repoRoot : findLocalRepo(repoId, { searchRoots: rootsFor(ctx, searchRoots) });
}

const HTTP_OP = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|TRACE)\s+(\S+)$/;

function searchToken(element) {
  const op = HTTP_OP.exec(element);
  if (op) return op[1];
  const bare = element.replace(/^[a-z]+:/, '').replace(/(\[[^\]]*\])+$/, '');
  const last = bare.slice(bare.lastIndexOf('.') + 1);
  return /^[A-Za-z_$][\w$-]*$/.test(last) ? last : null;
}

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// An HTTP path token starts with '/', so a word boundary there would reject `fetch("/api/orders/{id}")`.
const wordPattern = (t) => `${/^[\w$]/.test(t) ? '(?<![\\w$])' : ''}${escapeRegex(t)}${/[\w$]$/.test(t) ? '(?![\\w$])' : ''}`;

function referencingFiles(repoPath, elements) {
  const tokens = uniqSorted(elements.map(searchToken).filter((t) => t && t.length >= MIN_TOKEN));
  if (!tokens.length) return [];
  const listed = git(['ls-files', '-z'], { cwd: repoPath, timeoutMs: 30000 });
  if (!listed.ok) return [];
  const re = new RegExp(tokens.map(wordPattern).join('|'));
  const hits = [];
  for (const rel of listed.stdout.split('\0').filter(Boolean).sort(byText)) {
    if (hits.length >= MAX_FILES) break;
    try {
      const abs = join(repoPath, rel);
      const st = statSync(abs);
      if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
      const buf = readFileSync(abs);
      if (buf.subarray(0, 8000).includes(0)) continue;
      if (re.test(buf.toString('utf8'))) hits.push(rel);
    } catch {}
  }
  return hits;
}

const isBreaking = (r) => r.classification === 'breaking' || r.classification === 'unknown';

function elementsFor(report) {
  const of = (change) => uniqSorted(report.changes.filter((c) => c.change === change).map((c) => c.element));
  const found = of(isBreaking(report) ? 'breaking' : 'additive');
  return found.length ? found : [report.contractId];
}

function publisherOf(ctx, report) {
  if (report.contractId.startsWith('library:')) {
    return { repo: ctx.index.libraryRepo(report.contractId.slice('library:'.length)) ?? ctx.repoId };
  }
  const entry = ctx.index.contract(report.contractId);
  return { repo: entry?.repo ?? ctx.repoId, service: entry?.contract.service };
}

function canonicalDrafts(ctx, wheres, publisherRepos) {
  const byRepo = new Map();
  for (const w of wheres) {
    if (!w?.repo || publisherRepos.has(w.repo)) continue;
    if (!byRepo.has(w.repo)) byRepo.set(w.repo, []);
    byRepo.get(w.repo).push(w);
  }
  return [...byRepo.keys()].sort(byText).map((repo) => {
    const list = byRepo.get(repo);
    const paths = uniqSorted(list.map((w) => w.path).filter(Boolean));
    const where = paths.length ? ` (${paths.join(', ')})` : '';
    const reasons = uniqSorted(list.map((w) => w.reason)).join('; ');
    return {
      key: `c:${repo}`,
      repo,
      role: 'canonical',
      action: `make the change in its canonical home ${repo}${where} first: ${reasons}`,
      files: paths,
      team: ctx.index.teamFor(repo) ?? null,
      deps: [],
      contract: null,
    };
  });
}

/**
 * Canonical homes first, then the publishing repo, then consumers by repo id. A breaking (or
 * unclassifiable) change takes the compatible path: add new, migrate every consumer, remove old.
 * @param {{reports?: import('./impact.mjs').ImpactReport[], where?: {repo: string, path?: string, reason: string}[], searchRoots?: string[]}} input
 * @returns {{steps: PlanStep[], compatiblePath: boolean}}
 */
export function buildPlan(ctx, { reports = [], where: wheres = [], searchRoots } = {}) {
  if (!ctx?.snapshot) return { steps: [], compatiblePath: false };
  const sorted = [...reports].sort((a, b) => byText(a.contractId, b.contractId));
  const pubs = sorted.map((report) => ({ report, ...publisherOf(ctx, report) }));
  const canonical = canonicalDrafts(ctx, wheres, new Set(pubs.map((p) => p.repo)));
  const canonicalKeys = canonical.map((c) => c.key);

  const publisher = [];
  const consumer = [];
  const removal = [];
  pubs.forEach(({ report, repo, service }, i) => {
    const base = { repo, role: 'publisher', files: uniqSorted(report.sources ?? []), team: ctx.index.teamFor(repo, service) ?? null, contract: report.contractId };
    const elements = elementsFor(report);
    const names = quoted(elements);
    const first = `a:${i}`;
    if (!isBreaking(report)) {
      const action = report.classification === 'additive'
        ? `publish additive ${names} in ${repo} (no consumer migration needed)`
        : `publish neutral edit to \`${report.contractId}\` in ${repo} (no consumer impact)`;
      publisher.push({ ...base, key: first, action, deps: canonicalKeys });
      return;
    }
    publisher.push({ ...base, key: first, action: `add new ${names} alongside the old one in ${repo} (compatible path)`, deps: canonicalKeys });
    const migrations = [];
    const seen = new Set();
    for (const c of report.consumers) {
      if (seen.has(c.repo)) continue;
      seen.add(c.repo);
      const path = localPath(ctx, c.repo, searchRoots);
      migrations.push({
        key: `m:${i}:${c.repo}`,
        repo: c.repo,
        role: 'consumer',
        action: `migrate ${c.repo} off ${names}`,
        files: path ? referencingFiles(path, elements) : [],
        team: ctx.index.teamFor(c.repo, c.service) ?? null,
        deps: [first],
        contract: report.contractId,
      });
    }
    migrations.sort((a, b) => byText(a.repo, b.repo));
    consumer.push(...migrations);
    removal.push({ ...base, key: `r:${i}`, action: `remove old ${names} from ${repo}`, deps: migrations.length ? migrations.map((m) => m.key) : [first] });
  });

  const drafts = [...canonical, ...publisher, ...consumer, ...removal];
  const numberOf = new Map(drafts.map((d, i) => [d.key, i + 1]));
  const steps = drafts.map((d, i) => ({
    n: i + 1,
    repo: d.repo,
    role: d.role,
    action: d.action,
    files: d.files,
    team: d.team,
    dependsOn: d.deps.map((k) => numberOf.get(k)).sort((a, b) => a - b),
    contract: d.contract,
  }));
  return { steps, compatiblePath: reports.some(isBreaking) };
}

/** Plan for the current working tree: contract impact plus canonical-home matches for every changed file. */
export function planForWorkingTree(ctx, { warnings = [], searchRoots } = {}) {
  if (!ctx?.snapshot) return { steps: [], compatiblePath: false };
  const reports = impactForWorkingTree(ctx, { warnings });
  const wheres = [];
  for (const rel of workingTreeFiles(ctx.repoRoot, [])) {
    const w = whereFor(ctx, rel, { asPath: true });
    if (w) wheres.push(w);
  }
  return buildPlan(ctx, { reports, where: wheres, searchRoots });
}

// Excludes `files` and `team`: they follow clone contents and map data, and would rename the branch between runs.
export const planHash = (plan) => sha256(stableJson(plan.steps.map(({ repo, role, action, dependsOn, contract }) => ({ repo, role, action, dependsOn, contract })))).slice(0, 8);

const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

// The step number keeps two steps in one repo (add new, later remove old) from colliding on one branch.
function branchName(plan, step) {
  return `ontology/${slug(step.contract ?? step.repo) || 'plan'}-${planHash(plan)}-s${step.n}`;
}

function executeBranch(ctx, plan, step, searchRoots) {
  const repoPath = localPath(ctx, step.repo, searchRoots);
  if (!repoPath) return { ok: false, detail: `${step.repo} is not cloned under the search roots; use issue mode or pass --search <dir>` };
  const status = git(['status', '--porcelain'], { cwd: repoPath });
  if (!status.ok) return { ok: false, detail: `could not read git status in ${repoPath}: ${status.stderr.trim()}` };
  if (status.stdout.trim()) return { ok: false, detail: `working tree in ${repoPath} has uncommitted changes; commit or stash them first` };
  const branch = branchName(plan, step);
  if (git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repoPath }).ok) {
    return { ok: false, detail: `branch ${branch} already exists in ${repoPath}` };
  }
  const made = git(['switch', '-c', branch], { cwd: repoPath });
  if (!made.ok) return { ok: false, detail: `could not create branch ${branch} in ${repoPath}: ${made.stderr.trim()}` };
  return { ok: true, detail: `created branch ${branch} in ${repoPath}` };
}

// Prefers the hosts the map's repos.json declared; older snapshots lack them, so fall back to the clone url.
function repoEntryFor(ctx, repoId) {
  const declared = ctx.snapshot.repoHosts?.[repoId];
  if (declared?.host && declared.url) return { id: repoId, ...declared };
  const url = ctx.snapshot.repos?.[repoId]?.repo?.url;
  if (typeof url !== 'string') return null;
  const host = parseRepoUrl(url)?.host ?? '';
  return { id: repoId, url, host: host === 'github.com' ? 'github' : host.startsWith('gitlab.') ? 'gitlab' : 'git' };
}

export function planMarkdown(ctx, plan, step) {
  const row = (s) => `${s.n}. [${s.role}] ${s.repo}${s.team ? ` (${s.team.handle})` : ''}: ${s.action}${s.dependsOn.length ? ` (after step ${s.dependsOn.join(', ')})` : ''}`;
  const lines = [
    `## Plan step ${step.n} of ${plan.steps.length}`,
    '',
    step.action,
    '',
    `- Repo: ${step.repo}`,
    `- Role: ${step.role}`,
    `- Owning team: ${step.team?.handle ?? 'unknown'}`,
    `- Depends on: ${step.dependsOn.length ? step.dependsOn.map((d) => `step ${d}`).join(', ') : 'nothing'}`,
  ];
  if (step.files.length) lines.push('- Likely files:', ...step.files.map((f) => `  - \`${f}\``));
  lines.push('', '## Full plan', '', ...plan.steps.map(row), '', `Compatible path: ${plan.compatiblePath ? 'yes' : 'no'}`, '', `Generated by system-ontology from map snapshot ${ctx.mapCommit ?? 'unknown'}.`);
  return lines.join('\n');
}

async function executeIssue(ctx, plan, step, execImpl) {
  const entry = repoEntryFor(ctx, step.repo);
  if (!entry) return { ok: false, detail: `${step.repo} is not in the map snapshot` };
  if (entry.host === 'git') return { ok: false, detail: 'issue drafting unavailable on plain git' };
  try {
    const r = await hostFor(entry).createIssue({ repo: entry, title: `system-ontology: ${step.action}`, body: planMarkdown(ctx, plan, step) }, { execImpl });
    return r.ok ? { ok: true, detail: `created issue ${r.url}` } : { ok: false, detail: r.error };
  } catch (err) {
    return { ok: false, detail: err instanceof HostUnsupportedError ? 'issue drafting unavailable on plain git' : err.message };
  }
}

/**
 * Never commits or pushes. `branch` only creates a branch in a clean local clone; `issue` shells out to gh/glab.
 * @returns {Promise<{ok: boolean, detail: string}>}
 */
export async function executeStep(ctx, plan, n, { mode, searchRoots, execImpl } = {}) {
  const step = plan.steps.find((s) => s.n === n);
  if (!step) return { ok: false, detail: `plan has no step ${n}` };
  if (mode === 'branch') return executeBranch(ctx, plan, step, searchRoots);
  if (mode === 'issue') return executeIssue(ctx, plan, step, execImpl);
  return { ok: false, detail: `unknown mode '${mode}' (expected branch or issue)` };
}
