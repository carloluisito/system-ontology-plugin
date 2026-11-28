import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, sha256, stableJson } from './json.mjs';
import { gitDir, toPosix } from './paths.mjs';

// A blocked edit never reaches disk, so impact and plan read the proposed text from here instead.
const TTL_MS = 12 * 60 * 60 * 1000;

const pendingDir = (repoRoot) => join(gitDir(repoRoot), 'system-ontology', 'pending');
const pendingPath = (repoRoot, relPath) => join(pendingDir(repoRoot), `${sha256(toPosix(relPath))}.json`);
const textSha = (text) => (text === null ? null : sha256(text));

function readOnDisk(repoRoot, relPath) {
  try {
    return readFileSync(join(repoRoot, relPath), 'utf8');
  } catch {
    return null;
  }
}

/** `currentText` is the on-disk text the proposal was computed against (null for a file that does not exist yet). */
export function recordPending(repoRoot, relPath, currentText, proposedText, { now = Date.now } = {}) {
  const path = pendingPath(repoRoot, relPath);
  mkdirSync(pendingDir(repoRoot), { recursive: true });
  const doc = { relPath: toPosix(relPath), baseSha256: textSha(currentText), proposedText, at: new Date(now()).toISOString() };
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, stableJson(doc));
  renameSync(tmp, path);
}

function validEntry(repoRoot, path, now, relPath) {
  const doc = readJson(path, null);
  const fresh = doc && typeof doc.proposedText === 'string' && typeof doc.relPath === 'string' && Number(now()) - Date.parse(doc.at) < TTL_MS;
  const rel = relPath ?? doc?.relPath;
  // Once the file changes on disk (the edit went through, or another edit landed) the proposal no longer applies.
  if (!fresh || doc.relPath !== toPosix(rel) || textSha(readOnDisk(repoRoot, rel)) !== doc.baseSha256) {
    try {
      rmSync(path, { force: true });
    } catch {}
    return null;
  }
  return doc;
}

/** The proposed text of a blocked edit to `relPath`, or null when there is none or it no longer applies. */
export function readPending(repoRoot, relPath, { now = Date.now } = {}) {
  return validEntry(repoRoot, pendingPath(repoRoot, relPath), now, relPath)?.proposedText ?? null;
}

/** Repo-relative paths that have a proposal still in force. */
export function pendingPaths(repoRoot, { now = Date.now } = {}) {
  let names;
  try {
    names = readdirSync(pendingDir(repoRoot)).filter((n) => /^[0-9a-f]{64}\.json$/.test(n));
  } catch {
    return [];
  }
  return names.map((n) => validEntry(repoRoot, join(pendingDir(repoRoot), n), now)?.relPath).filter(Boolean).sort();
}
