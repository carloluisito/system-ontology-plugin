import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, stableJson } from './json.mjs';
import { gitDir, toPosix } from './paths.mjs';

const HOUR_MS = 60 * 60 * 1000;

const acksPath = (repoRoot) => join(gitDir(repoRoot), 'system-ontology', 'acks.json');
const keyOf = (kind, relPath) => `${kind}\u0000${toPosix(relPath)}`;

function readAcks(repoRoot) {
  const doc = readJson(acksPath(repoRoot), null);
  return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : {};
}

/** @param {string} kind 'impact' | 'where' | `meaning:<id>` */
export function recordAck(repoRoot, relPath, kind, { now = Date.now } = {}) {
  const path = acksPath(repoRoot);
  const acks = { ...readAcks(repoRoot), [keyOf(kind, relPath)]: new Date(now()).toISOString() };
  mkdirSync(join(path, '..'), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, stableJson(acks));
  renameSync(tmp, path);
}

export function hasAck(repoRoot, relPath, kind, { ttlHours = 12, now = Date.now } = {}) {
  const at = Date.parse(readAcks(repoRoot)[keyOf(kind, relPath)]);
  return !Number.isNaN(at) && Number(now()) - at < ttlHours * HOUR_MS;
}

export function clearAcks(repoRoot) {
  rmSync(acksPath(repoRoot), { force: true });
}
