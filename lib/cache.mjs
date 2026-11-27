import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { loadRepoConfig } from './config.mjs';
import { git } from './git.mjs';
import { buildConsumerIndex, buildIndex } from './graph.mjs';
import { readJson, sha256 } from './json.mjs';
import { dataDir, findRepoRoot, toPosix } from './paths.mjs';
import { loadSchema, validate } from './schema.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const GIT_ENV = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
const MANIFEST_REL = '.ontology/manifest.json';

export function mapCacheDir(mapUrl, { dataDirFn = dataDir } = {}) {
  return join(dataDirFn(), 'maps', sha256(mapUrl).slice(0, 16));
}

function headCommit(dir) {
  const r = git(['rev-parse', 'HEAD'], { cwd: dir, timeoutMs: 3000 });
  return r.ok ? r.stdout.trim() : null;
}

// Git rewrites local clone sources to absolute paths, so compare those in absolute posix form.
function normalizeUrl(url) {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(url) || /^[^/\\\s]+@[^:/\\\s]+:/.test(url) ? url : toPosix(resolve(url));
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
  rmSync(old, { recursive: true, force: true });
}

/**
 * Refreshes the shallow map clone. Never throws; on failure the previous cache is left untouched.
 * `timeoutMs` bounds the total time across every git call.
 */
export function syncMap(mapUrl, { timeoutMs = 8000, dataDirFn = dataDir } = {}) {
  const dir = mapCacheDir(mapUrl, { dataDirFn });
  const deadline = Date.now() + timeoutMs;
  const exec = (args, cwd) => {
    const left = deadline - Date.now();
    if (left <= 0) return { ok: false, stdout: '', stderr: `timed out after ${timeoutMs}ms`, code: -1 };
    return git(args, { cwd, timeoutMs: left, env: GIT_ENV });
  };
  const failure = (what, r) => ({
    ok: false,
    dir,
    commit: existsSync(dir) ? headCommit(dir) : null,
    warning: `${what}: ${(r.stderr || 'unknown error').trim().split(/\r?\n/).pop()}`,
  });

  try {
    if (existsSync(join(dir, '.git'))) {
      const origin = exec(['config', '--get', 'remote.origin.url'], dir);
      if (origin.ok && normalizeUrl(origin.stdout.trim()) === normalizeUrl(mapUrl)) {
        const fetched = exec(['fetch', '--depth', '1', 'origin'], dir);
        if (!fetched.ok) return failure('could not fetch map', fetched);
        const reset = exec(['reset', '--hard', 'FETCH_HEAD'], dir);
        if (!reset.ok) return failure('could not update map cache', reset);
        return { ok: true, dir, commit: headCommit(dir) };
      }
    }

    mkdirSync(dirname(dir), { recursive: true });
    const tmp = join(dirname(dir), `${basename(dir)}.tmp-${process.pid}`);
    rmSync(tmp, { recursive: true, force: true });
    const cloned = exec(['clone', '--depth', '1', '--quiet', '--', mapUrl, tmp]);
    if (!cloned.ok) {
      rmSync(tmp, { recursive: true, force: true });
      return failure('could not clone map', cloned);
    }
    try {
      swapIn(tmp, dir);
    } catch (err) {
      rmSync(tmp, { recursive: true, force: true });
      return failure('could not install map cache', { stderr: err.message });
    }
    return { ok: true, dir, commit: headCommit(dir) };
  } catch (err) {
    return failure('map sync failed', { stderr: err.message });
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
  const repos = { ...snapshot.repos, [repoId]: manifest };
  return { ...snapshot, repos, consumerIndex: buildConsumerIndex(repos) };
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
    mapCommit = headCommit(dir);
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
