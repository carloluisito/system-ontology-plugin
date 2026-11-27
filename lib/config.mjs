import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readJson } from './json.mjs';
import { loadSchema, validate } from './schema.mjs';

export const CONFIG_REL = '.ontology/config.json';
export const DEFAULT_STALE_DAYS = 7;

/** Returns null when the repo has no config; throws with a readable message when the config is unusable. */
export function loadRepoConfig(repoRoot) {
  const path = join(repoRoot, CONFIG_REL);
  if (!existsSync(path)) return null;
  const doc = readJson(path);
  const v = validate(doc, loadSchema('config'));
  if (!v.ok) throw new Error(`${CONFIG_REL} is invalid: ${v.errors.join('; ')}`);
  if (doc.staleDays !== undefined && doc.staleDays < 0) throw new Error(`${CONFIG_REL} is invalid: staleDays must not be negative`);
  return { mapUrl: doc.mapUrl, repoId: doc.repoId, staleDays: doc.staleDays ?? DEFAULT_STALE_DAYS };
}
