import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const stripBom = (text) => text.replace(/^\uFEFF/, '');
export const parseJson = (text) => JSON.parse(stripBom(text));

export function readJson(path, fallback) {
  try {
    return parseJson(readFileSync(path, 'utf8'));
  } catch (err) {
    if (fallback !== undefined) return fallback;
    throw new Error(`cannot read JSON at ${path}: ${err.message}`);
  }
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, sortKeys(value[k])]));
  }
  return value;
}

export function stableJson(value) {
  return `${JSON.stringify(sortKeys(value), null, 2)}\n`;
}

export function writeJsonStable(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, stableJson(value));
}

export function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}
