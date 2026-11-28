import { existsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { readJson } from './json.mjs';
import { loadSchema, validate } from './schema.mjs';

export const CONFIG_REL = '.ontology/config.json';
export const DEFAULT_STALE_DAYS = 7;

// Scheme of two or more characters ("https:", "ext::") or scp-like "user@host:path"; a single letter is a Windows drive.
export function isRemoteUrl(value) {
  return /^[a-z][a-z0-9+.-]+:/i.test(value) || /^[^/\\\s]+@[^:/\\\s]+:/.test(value);
}

/** Relative local mapUrls resolve against the repo root. Returns null when the repo has no config; throws with a readable message when the config is unusable. */
export function loadRepoConfig(repoRoot) {
  const path = join(repoRoot, CONFIG_REL);
  if (!existsSync(path)) return null;
  const doc = readJson(path);
  const v = validate(doc, loadSchema('config'));
  if (!v.ok) throw new Error(`${CONFIG_REL} is invalid: ${v.errors.join('; ')}`);
  if (doc.staleDays !== undefined && doc.staleDays < 0) throw new Error(`${CONFIG_REL} is invalid: staleDays must not be negative`);
  const mapUrl = doc.mapUrl.trim();
  if (!mapUrl) throw new Error(`${CONFIG_REL} is invalid: mapUrl must not be empty`);
  return { mapUrl: isRemoteUrl(mapUrl) || isAbsolute(mapUrl) ? mapUrl : resolve(repoRoot, mapUrl), repoId: doc.repoId, staleDays: doc.staleDays ?? DEFAULT_STALE_DAYS };
}
