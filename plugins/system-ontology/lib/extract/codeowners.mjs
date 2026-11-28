import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { stripBom } from '../json.mjs';

// GitHub's lookup order; GitLab's (root, docs, .gitlab) is a subset of the same files.
const LOCATIONS = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS', '.gitlab/CODEOWNERS'];
const SECTION_HEADER = /^\^?\[[^\]]+\](?:\[\d+\])?(?:\s|$)/;

function tokenize(line) {
  const tokens = [];
  let cur = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '\\' && i + 1 < line.length) {
      cur += c + line[i + 1];
      i++;
    } else if (/\s/.test(c)) {
      if (cur) tokens.push(cur);
      cur = '';
    } else cur += c;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

export function parseCodeowners(text) {
  const entries = [];
  for (const raw of stripBom(text).split(/\r\n|\r|\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || SECTION_HEADER.test(line)) continue;
    const [pattern, ...rest] = tokenize(line);
    const commentAt = rest.findIndex((t) => t.startsWith('#'));
    entries.push({ pattern, owners: commentAt === -1 ? rest : rest.slice(0, commentAt) });
  }
  return entries;
}

export function findCodeowners(repoRoot) {
  for (const path of LOCATIONS) {
    const file = join(repoRoot, path);
    try {
      if (!statSync(file).isFile()) continue;
      return { path, entries: parseCodeowners(readFileSync(file, 'utf8')) };
    } catch {}
  }
  return null;
}
