import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { isRemoteUrl, loadRepoConfig } from './config.mjs';
import { git } from './git.mjs';
import { buildConsumerIndex, buildIndex, manifestIdentityProblem } from './graph.mjs';
import { readJson, sha256 } from './json.mjs';
import { dataDir, findRepoRoot, gitDir, toPosix } from './paths.mjs';
import { loadSchema, validate } from './schema.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const LOCK_STALE_MS = 60 * 1000;
// mapUrl comes from a committed, untrusted file: refuse transports such as ext:: and fd:: that run commands.
const GIT_ENV = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ALLOW_PROTOCOL: 'https:http:ssh:git:file' };
const MANIFEST_REL = '.ontology/manifest.json';
const UNREACHABLE = /could not resolve|unable to access|connect|timed out|etimedout|does not exist|does not appear to be a git repository|could not read from remote/i;

export function mapCacheDir(mapUrl, { dataDirFn = dataDir } = {}) {
  return join(dataDirFn(), 'maps', sha256(mapUrl).slice(0, 16));
}

// Reads HEAD without spawning git: loadContext runs on every guarded edit.
function readHeadCommit(repoDir) {
  try {
    const gd = gitDir(repoDir);
    const head = readFileSync(join(gd, 'HEAD'), 'utf8').trim();
    const sha = /^[0-9a-f]{40,64}$/;
    if (sha.test(head)) return head;
    const ref = /^ref:\s*(\S+)$/.exec(head)?.[1];
    if (!ref) return null;
    try {
      const loose = readFileSync(join(gd, ref), 'utf8').trim();
      if (sha.test(loose)) return loose;
    } catch {}
    for (const line of readFileSync(join(gd, 'packed-refs'), 'utf8').split(/\r?\n/)) {
      const [id, name] = line.split(' ');
      if (name === ref && sha.test(id)) return id;
    }
  } catch {}
  return null;
}

// Git rewrites local clone sources to absolute paths, so compare those in absolute posix form.
function normalizeUrl(url) {
  return isRemoteUrl(url) ? url : toPosix(resolve(url));
}

function firstProblem(stderr) {
  const lines = String(stderr).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.find((l) => /^(fatal|error):/i.test(l)) ?? lines[0] ?? 'unknown error';
}

function swapIn(tmp, dir) {
  if (!existsSync(dir)) {
    renameSync(tmp, dir);
    return;
  }
  const old = `${dir}.old-${process.pid}`;
  renameSync(dir, old);
  try {
    renameSync(tmp, dir);
  } catch (err) {
    renameSync(old, dir);
    throw err;
  }
  // The swap succeeded; a leftover old copy is swept by the next sync.
  try {
    rmSync(old, { recursive: true, force: true });
  } catch {}
}

function sweepLeftovers(dir) {
  const base = basename(dir);
  try {
    for (const name of readdirSync(dirname(dir))) {
      if (name.startsWith(`${base}.tmp-`) || name.startsWith(`${base}.old-`)) {
        rmSync(join(dirname(dir), name), { recursive: true, force: true });
      }
    }
  } catch {}
}

// mkdir is atomic on every platform. Returns a release function, or null when another sync holds a live lock.
function acquireLock(lockPath) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(lockPath);
      return () => {
        try {
          rmSync(lockPath, { recursive: true, force: true });
        } catch {}
      };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs <= LOCK_STALE_MS) return null;
        rmSync(lockPath, { recursive: true, force: true });
      } catch {}
    }
  }
  return null;
}

/**
 * Refreshes the shallow map clone. Never throws; on failure the previous cache is left untouched.
 * `timeoutMs` bounds the total time across every git call. When another session is already syncing
 * the same map, returns `{ ok: true, skipped: true }` and leaves the cache to that session.
 */
export function syncMap(mapUrl, { timeoutMs = 8000, dataDirFn = dataDir } = {}) {
  const dir = mapCacheDir(mapUrl, { dataDirFn });
  const deadline = Date.now() + timeoutMs;
  const exec = (args, cwd) => {
    const left = deadline - Date.now();
    if (left <= 0) return { ok: false, stdout: '', stderr: `timed out after ${timeoutMs}ms`, code: -1 };
    return git(args, { cwd, timeoutMs: left, env: GIT_ENV });
  };
  const failure = (what, r) => {
    const problem = firstProblem(r.stderr || '');
    return {
      ok: false,
      dir,
      commit: existsSync(dir) ? readHeadCommit(dir) : null,
      unreachable: UNREACHABLE.test(r.stderr || ''),
      warning: `${what}: ${problem}`,
    };
  };

  let release = null;
  try {
    mkdirSync(dirname(dir), { recursive: true });
    release = acquireLock(`${dir}.lock`);
    if (!release) return { ok: true, skipped: true, dir, commit: readHeadCommit(dir) };

    let updateFailure = null;
    if (existsSync(join(dir, '.git'))) {
      const origin = exec(['config', '--get', 'remote.origin.url'], dir);
      if (origin.ok && normalizeUrl(origin.stdout.trim()) === normalizeUrl(mapUrl)) {
        const fetched = exec(['fetch', '--depth', '1', 'origin'], dir);
        const reset = fetched.ok ? exec(['reset', '--hard', 'FETCH_HEAD'], dir) : null;
        if (fetched.ok && reset.ok) return { ok: true, dir, commit: readHeadCommit(dir) };
        // A killed git can leave index.lock behind; recloning heals it instead of failing every later sync.
        updateFailure = fetched.ok ? failure('could not update map cache', reset) : failure('could not fetch map', fetched);
      }
    }

    sweepLeftovers(dir);
    const tmp = join(dirname(dir), `${basename(dir)}.tmp-${process.pid}`);
    const cloned = exec(['clone', '--depth', '1', '--quiet', '--', mapUrl, tmp]);
    if (!cloned.ok) {
      rmSync(tmp, { recursive: true, force: true });
      return updateFailure ?? failure('could not clone map', cloned);
    }
    try {
      swapIn(tmp, dir);
    } catch (err) {
      rmSync(tmp, { recursive: true, force: true });
      return failure('could not install map cache', { stderr: err.message });
    }
    return { ok: true, dir, commit: readHeadCommit(dir) };
  } catch (err) {
    return failure('map sync failed', { stderr: err.message });
  } finally {
    release?.();
  }
}

function readSnapshot(dir, warnings) {
  const path = join(dir, 'snapshot.json');
  if (!existsSync(path)) {
    warnings.push('no map snapshot in the local cache; run `ontology sync`');
    return null;
  }
  try {
    const snapshot = readJson(path);
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot) || !snapshot.repos || typeof snapshot.repos !== 'object') {
      throw new Error('missing repos');
    }
    return snapshot;
  } catch (err) {
    warnings.push(`map snapshot in the local cache is malformed (${err.message}); run \`ontology sync\``);
    return null;
  }
}

function withLocalManifest(snapshot, repoRoot, repoId, warnings) {
  const path = join(repoRoot, MANIFEST_REL);
  if (!existsSync(path)) return snapshot;
  let manifest;
  try {
    manifest = readJson(path);
  } catch (err) {
    warnings.push(`${MANIFEST_REL} is unreadable (${err.message}); using the snapshot entry for ${repoId}`);
    return snapshot;
  }
  const v = validate(manifest, loadSchema('manifest'));
  if (!v.ok) {
    warnings.push(`${MANIFEST_REL} is invalid (${v.errors[0]}); using the snapshot entry for ${repoId}`);
    return snapshot;
  }
  const problem = manifestIdentityProblem(manifest, repoId);
  if (problem) {
    warnings.push(`${MANIFEST_REL}: ${problem}; using the snapshot entry for ${repoId}`);
    return snapshot;
  }
  const repos = { ...snapshot.repos, [repoId]: manifest };
  return { ...snapshot, repos, consumerIndex: buildConsumerIndex(repos) };
}

/** The freshness facts every answer carries, so a reader can tell how far to trust it. */
export function snapshotSummary(ctx) {
  const fetchErrors = ctx?.snapshot?.fetchErrors;
  return { commit: ctx?.mapCommit ?? null, ageDays: ctx?.ageDays ?? null, stale: Boolean(ctx?.stale), fetchErrors: Array.isArray(fetchErrors) ? fetchErrors.length : 0 };
}

/**
 * Null means "not configured" (no repo root or no config). An existing but invalid config yields a context
 * with `config: null`, `snapshot: null` and a warning, so callers can tell the user instead of staying silent.
 */
export function loadContext(cwd, { now = Date.now, dataDirFn = dataDir } = {}) {
  const repoRoot = findRepoRoot(cwd);
  if (!repoRoot) return null;
  const warnings = [];
  let config;
  try {
    config = loadRepoConfig(repoRoot);
  } catch (err) {
    return { repoRoot, repoId: null, config: null, snapshot: null, index: null, mapCommit: null, ageDays: null, stale: false, warnings: [err.message] };
  }
  if (!config) return null;

  const dir = mapCacheDir(config.mapUrl, { dataDirFn });
  let snapshot = readSnapshot(dir, warnings);
  let index = null;
  let ageDays = null;
  let stale = false;
  let mapCommit = null;

  if (snapshot) {
    snapshot = withLocalManifest(snapshot, repoRoot, config.repoId, warnings);
    index = buildIndex(snapshot);
    mapCommit = readHeadCommit(dir);
    const generated = Date.parse(snapshot.generatedAt);
    if (Number.isNaN(generated)) {
      warnings.push('map snapshot has no valid generatedAt; treating it as stale');
      stale = true;
    } else {
      ageDays = Math.max(0, Math.floor((Number(now()) - generated) / DAY_MS));
      stale = ageDays > config.staleDays;
    }
  }
  return { repoRoot, repoId: config.repoId, config, snapshot, index, mapCommit, ageDays, stale, warnings };
}
