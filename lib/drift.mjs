import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { driftBetween, extractRepo } from './extract/index.mjs';
import { readJson } from './json.mjs';
import { loadSchema, validate } from './schema.mjs';

export const MANIFEST_REL = '.ontology/manifest.json';

// Returns an error string rather than throwing so drift checks can report an unusable manifest as drift.
export function loadCommitted(manifestPath) {
  if (!existsSync(manifestPath)) return { manifest: null };
  let manifest;
  try {
    manifest = readJson(manifestPath);
  } catch (err) {
    return { error: err.message };
  }
  const v = validate(manifest, loadSchema('manifest'));
  return v.ok ? { manifest } : { error: `${MANIFEST_REL} is invalid: ${v.errors.join('; ')}` };
}

/** @returns {{ok: boolean, differences: {field: string, id?: string, detail: string}[], warnings: string[]}} */
export function checkManifestDrift(repoRoot, { knownLibraries = [] } = {}) {
  const committed = loadCommitted(join(repoRoot, MANIFEST_REL));
  const { manifest: fresh, warnings, sourceErrors } = extractRepo(repoRoot, committed.manifest ?? null, { knownLibraries });
  let differences;
  if (committed.error) differences = [{ field: 'manifest', detail: committed.error }];
  else if (!committed.manifest) differences = [{ field: 'manifest', detail: `${MANIFEST_REL} is missing; run 'ontology extract --write'` }];
  else {
    differences = driftBetween(fresh, committed.manifest);
    for (const { id, detail } of sourceErrors) differences.push({ field: 'publishes', id, detail });
  }
  return { ok: differences.length === 0, differences, warnings };
}
