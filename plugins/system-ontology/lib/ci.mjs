import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_REL } from './config.mjs';
import { MANIFEST_REL, checkManifestDrift, loadCommitted } from './drift.mjs';
import { git, readFileAtRef } from './git.mjs';
import { buildConsumerIndex, buildIndex, manifestIdentityProblem } from './graph.mjs';
import { HostUnsupportedError } from './hosts/index.mjs';
import { impactForFile } from './impact.mjs';
import { parseJson, stableJson } from './json.mjs';
import { toPosix } from './paths.mjs';
import { loadSchema, validate } from './schema.mjs';

const ACK_LABEL = 'ontology-ack';
const INACTIVE = 'system-ontology not configured on base; gate inactive for this PR';
const ACKS_UNSUPPORTED = "approval and label acks are unavailable on plain git; host this repo on GitHub or GitLab, or set the contract's policy to free";
const lower = (v) => String(v).toLowerCase();

/** Carries a reason that is shown verbatim instead of being prefixed as a host error. */
class GateError extends Error {}

const row = (contractId, classification, policy, status, reason) => ({ contractId, classification, policy, status, reason });
const failRow = (contractId, reason, classification = null, policy = null) => row(contractId, classification, policy, 'fail', reason);
const finish = (results) => ({ ok: results.every((r) => r.status === 'pass'), results });

const validRef = (ref) => typeof ref === 'string' && ref !== '' && !ref.startsWith('-');

function changedFiles(repoRoot, base, head) {
  const r = git(['diff', '--name-only', '--no-renames', '-z', base, head, '--'], { cwd: repoRoot, timeoutMs: 60000 });
  if (!r.ok) return { error: `could not list changed files between base and head: ${r.stderr.trim() || `git exited ${r.code}`}` };
  return { files: [...new Set(r.stdout.split('\0').filter(Boolean).map(toPosix))].sort() };
}

const asArray = (v) => (Array.isArray(v) ? v : []);
const asObjects = (v) => asArray(v).filter((x) => x !== null && typeof x === 'object');

// Unknown policies rank strictest so a typo can never loosen the gate.
const STRICTNESS = ['free', 'ack-by-anyone', 'breaking-needs-consumer-ack', 'breaking-forbidden'];
const rank = (policy) => (STRICTNESS.includes(policy) ? STRICTNESS.indexOf(policy) : STRICTNESS.length);
const stricter = (a, b) => (rank(b) > rank(a) ? b : a);

// The head manifest is written by the PR under review, so the gate also judges every change by what the base published:
// that covers a deleted contract, a renamed id that would orphan its consumers, and a loosened policy.
function baseContext(ctx, base) {
  const r = readFileAtRef(ctx.repoRoot, base, MANIFEST_REL);
  if (r.status !== 'ok') return null;
  let manifest;
  try {
    manifest = parseJson(r.text);
  } catch {
    return null;
  }
  if (!validate(manifest, loadSchema('manifest')).ok) return null;
  const repos = { ...ctx.snapshot.repos, [ctx.repoId]: manifest };
  const snapshot = { ...ctx.snapshot, repos, consumerIndex: buildConsumerIndex(repos) };
  return { ...ctx, snapshot, index: buildIndex(snapshot), manifest };
}

const IDENTITY_CHANGED = 'contract identity/policy changed in this PR; review it separately';
const sameList = (a, b) => stableJson([...asArray(a)].sort()) === stableJson([...asArray(b)].sort());

/** Ids of base contracts whose id, policy or formerly the head manifest changes. A contract removed outright is not listed. */
function identityChanges(baseManifest, headManifest) {
  const head = asObjects(headManifest?.publishes);
  const headById = new Map(head.map((c) => [c.id, c]));
  const changed = [];
  for (const b of asObjects(baseManifest?.publishes)) {
    const h = headById.get(b.id);
    if (h) {
      if ((h.policy ?? null) !== (b.policy ?? null) || !sameList(h.formerly, b.formerly)) changed.push(b.id);
      continue;
    }
    const sources = new Set(asArray(b.sources));
    if (head.some((c) => asArray(c.formerly).includes(b.id) || asArray(c.sources).some((s) => sources.has(s)))) changed.push(b.id);
  }
  return changed.sort();
}

// Both texts null makes impactForFile report only whether the file is a contract source or library public path.
const PROBE = { oldText: null, newText: null };

// The gate trusts the map named by the base config; a PR that edits it could point the gate at a map that approves everything.
// A base without a config means the repo was not gated yet, so the PR that adds it is not blocked.
function mapConfigStatus(repoRoot, base) {
  const before = readFileAtRef(repoRoot, base, CONFIG_REL);
  if (before.status === 'error') return { error: `could not read base version of ${CONFIG_REL}` };
  if (before.status === 'missing') return { inactive: true };
  const baseText = before.text;
  let current = null;
  try {
    current = readFileSync(join(repoRoot, CONFIG_REL), 'utf8');
  } catch {}
  if (baseText === current) return null;
  if (current !== null) {
    try {
      if (stableJson(parseJson(baseText)) === stableJson(parseJson(current))) return null;
    } catch {}
  }
  return { error: 'map config changed in this PR; review it separately' };
}

// Each file is judged in both the head and the base context; the group takes the base contract id when the base has one.
function groupChangedContracts(ctx, baseCtx, base, head, files) {
  const groups = new Map();
  for (const rel of files) {
    const contexts = [ctx, baseCtx].filter(Boolean).map((c) => ({ c, probe: impactForFile(c, rel, PROBE) })).filter((x) => x.probe);
    if (!contexts.length) continue;
    const id = (contexts.find((x) => x.c === baseCtx) ?? contexts[0]).probe.contractId;
    if (!groups.has(id)) groups.set(id, { id, reports: [], problems: [] });
    const group = groups.get(id);

    const before = readFileAtRef(ctx.repoRoot, base, rel);
    const after = readFileAtRef(ctx.repoRoot, head, rel);
    if (before.status === 'error') group.problems.push(`could not read base version of ${rel}`);
    if (after.status === 'error') group.problems.push(`could not read head version of ${rel}`);
    if (before.status === 'error' || after.status === 'error') continue;
    const texts = { oldText: before.status === 'ok' ? before.text : null, newText: after.status === 'ok' ? after.text : null };
    for (const { c } of contexts) group.reports.push(impactForFile(c, rel, texts));
  }
  return [...groups.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function mergeReports(reports) {
  const classes = reports.map((r) => r.classification);
  const classification = classes.includes('unknown') ? 'unknown' : classes.includes('breaking') ? 'breaking' : classes.includes('additive') ? 'additive' : 'neutral';
  const seen = new Set();
  const consumers = reports.flatMap((r) => r.consumers).filter((c) => {
    const key = `${c.repo}\u0000${c.service ?? ''}`;
    return seen.has(key) ? false : seen.add(key);
  });
  return { classification, policy: reports.map((r) => r.policy).reduce(stricter), consumers };
}

function hostCalls({ host, pr, hostOpts }) {
  const cache = new Map();
  const once = (key, fn) => {
    if (!cache.has(key)) cache.set(key, (async () => fn())());
    return cache.get(key);
  };
  const ready = () => {
    if (host?.name === 'git') throw new HostUnsupportedError('unavailable on plain git');
    if (!pr) throw new GateError('no pull request context');
    if (!host) throw new GateError('cannot determine the host of this repository; pass --host or declare it in repos.json');
  };
  const call = (key, fn) => once(key, () => {
    ready();
    return fn();
  });
  return {
    pullRequest: () => call('pr', async () => {
      const data = await host.prLabelsAndBody({ repo: pr.repo, number: pr.number }, hostOpts);
      return { labels: (data.labels ?? []).map(lower), body: data.body ?? '', author: data.author ? lower(data.author) : null };
    }),
    approvers: () => call('approvals', async () => (await host.approvals({ repo: pr.repo, number: pr.number }, hostOpts)).map(lower)),
    members: (team) => call(`team:${team.handle}`, async () => (await host.teamMembers(team, { ...hostOpts, repo: pr.repo })).map(lower)),
  };
}

function bodyAcks(body, contractId) {
  return body.split(/\r?\n/).some((line) => {
    const m = /^\s*ontology-ack:\s*(\S+)\s*$/i.exec(line);
    return m !== null && m[1] === contractId;
  });
}

async function checkAnyoneAck(id, calls) {
  const { labels, body } = await calls.pullRequest();
  if (labels.includes(ACK_LABEL) || bodyAcks(body, id)) return null;
  return `needs the '${ACK_LABEL}' label or a body line 'ontology-ack: ${id}'`;
}

async function checkConsumerAck(ctx, consumers, calls) {
  const teams = new Map();
  const unowned = [];
  for (const c of consumers) {
    const team = ctx.index.teamFor(c.repo, c.service);
    if (team) teams.set(lower(team.handle), team);
    else unowned.push(c.repo);
  }
  if (unowned.length) return `no owning team for ${[...new Set(unowned)].join(', ')}; add it to teams.json`;

  const { author } = await calls.pullRequest();
  const approvers = (await calls.approvers()).filter((a) => a !== author);
  const missing = [];
  for (const team of teams.values()) {
    const members = await calls.members(team);
    if (!approvers.some((a) => members.includes(a))) missing.push(team.handle);
  }
  return missing.length ? `missing approval from a member of ${missing.join(', ')}` : null;
}

async function evaluate(ctx, group, calls) {
  const { id } = group;
  if (group.problems.length) return failRow(id, group.problems.join('; '), 'unknown');
  const { classification, policy, consumers } = mergeReports(group.reports);
  const verdict = (status, reason) => row(id, classification, policy, status, reason);
  if (classification !== 'breaking' && classification !== 'unknown') return verdict('pass', 'not a breaking change');
  if (policy === 'free') return verdict('pass', 'policy free');
  if (policy === 'breaking-forbidden') return verdict('fail', 'breaking changes are forbidden by policy');
  if (consumers.length === 0) return verdict('pass', 'no consumers listed');

  try {
    if (policy === 'ack-by-anyone') {
      const problem = await checkAnyoneAck(id, calls);
      return problem ? verdict('fail', problem) : verdict('pass', 'acknowledged by label or body line');
    }
    if (policy === 'breaking-needs-consumer-ack') {
      const problem = await checkConsumerAck(ctx, consumers, calls);
      return problem ? verdict('fail', problem) : verdict('pass', 'approved by every consuming team');
    }
    return verdict('fail', `unknown policy '${policy}'`);
  } catch (err) {
    if (err instanceof HostUnsupportedError) {
      return verdict('fail', ACKS_UNSUPPORTED);
    }
    return verdict('fail', err instanceof GateError ? err.message : `host error: ${err.message}`);
  }
}

/**
 * Fails closed: any problem reading git or the host turns into a failing result, never a pass.
 * `host` is a host adapter, `pr` is `{repo: repoEntry, number}` or null, and `hostOpts` goes to every adapter call.
 * Run with the head commit checked out: the drift check and the manifest come from the working tree,
 * while the map config must equal the one at `base`.
 * @returns {Promise<{ok: boolean, results: {contractId: string, classification: string|null, policy: string|null, status: 'pass'|'fail', reason: string}[]}>}
 */
export async function ciCheck(ctx, { base, head, host = null, pr = null, hostOpts = {}, knownLibraries = [] } = {}) {
  try {
    const noMap = () => finish([failRow('map', `no usable map snapshot: ${ctx?.warnings?.[0] ?? 'run ontology sync first'}`)]);
    if (!ctx?.repoRoot) return noMap();
    if (!validRef(base) || !validRef(head)) return finish([failRow('diff', 'invalid base or head ref')]);

    const listed = changedFiles(ctx.repoRoot, base, head);
    if (listed.error) return finish([failRow('diff', listed.error)]);

    const config = mapConfigStatus(ctx.repoRoot, base);
    if (config?.inactive) return finish([row('-', null, null, 'pass', INACTIVE)]);
    if (config) return finish([failRow('config', config.error)]);

    if (!ctx.snapshot || !ctx.index) return noMap();

    const drift = checkManifestDrift(ctx.repoRoot, { knownLibraries });
    if (!drift.ok) {
      const detail = drift.differences.map((d) => `${d.field}${d.id ? ` ${d.id}` : ''}: ${d.detail}`).join('; ');
      return finish([failRow('manifest', `manifest drift: ${detail}`)]);
    }

    // Read directly: loadContext silently falls back to the snapshot entry when the local manifest names another repo.
    const headManifest = loadCommitted(join(ctx.repoRoot, MANIFEST_REL)).manifest;
    const foreign = manifestIdentityProblem(headManifest, ctx.repoId);
    if (foreign) return finish([failRow('manifest', foreign)]);

    const baseCtx = baseContext(ctx, base);
    const results = baseCtx ? identityChanges(baseCtx.manifest, headManifest).map((id) => failRow(id, IDENTITY_CHANGED)) : [];
    const calls = hostCalls({ host, pr, hostOpts });
    for (const group of groupChangedContracts(ctx, baseCtx, base, head, listed.files)) results.push(await evaluate(ctx, group, calls));
    return finish(results);
  } catch (err) {
    return finish([failRow('ci', `ci check failed: ${err.message}`)]);
  }
}
