import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { libraryHomePath, matchMeaning } from './meaning.mjs';
import { toPosix, toRepoRelative } from './paths.mjs';
import { canonicalHomeFor, duplicationFor, libraryOwner } from './rules.mjs';

/** A query starting with `./`, one with a slash and no spaces, or one naming an existing file under `baseDir`. Dotted identifiers such as `Money.format` are text. */
export function isPathQuery(query, baseDir) {
  const q = String(query).trim();
  if (/^\.[\\/]/.test(q)) return true;
  if (!/\s/.test(q) && /[\\/]/.test(q)) return true;
  return q !== '' && baseDir !== undefined && existsSync(join(baseDir, q));
}

/** Decides once whether `query` is a path and makes it repo-relative; `normalized` is null for a path outside the repository. */
export function locateQuery(repoRoot, query, baseDir) {
  const asPath = isPathQuery(query, baseDir);
  return { asPath, normalized: asPath ? toRepoRelative(repoRoot, resolve(baseDir, query)) : query };
}

function whereForPath(ctx, query) {
  const relPath = toPosix(query.trim()).replace(/^\.\//, '');
  const home = canonicalHomeFor(ctx.repoId, relPath, ctx);
  if (home) {
    const concept = home.concept ? ` for concept ${home.concept}` : '';
    return { repo: home.repo, path: home.repoPath, reason: `${relPath} matches a canonical-home rule${concept}`, ...(home.concept && { concept: home.concept }) };
  }
  const dup = duplicationFor(ctx.repoId, relPath, ctx);
  if (dup) {
    const by = dup.matched === 'path' ? 'path' : 'file name';
    return { repo: libraryOwner(dup.library, ctx), path: libraryHomePath(dup.library, ctx), reason: `${relPath} matches the ${by} duplication guard for library ${dup.library}` };
  }
  return null;
}

function whereForText(ctx, query) {
  const [match] = matchMeaning(null, [query], ctx);
  if (!match) return null;
  if (match.kind === 'concept') return { repo: match.home.repo, path: match.home.path, reason: `concept ${match.id} (${match.via})`, concept: match.id };
  return { repo: match.home.repo, path: match.home.path, reason: `${match.via} is published by ${match.home.repo}` };
}

/**
 * `asPath` lets the caller decide once whether the query is a path. Path queries are repo-relative
 * and use the canonical-home then duplication rules; anything else is matched against glossary
 * concepts, aliases and shared library symbols.
 * @returns {{repo: string, path: string, reason: string, concept?: string}|null}
 */
export function where(ctx, query, { asPath = isPathQuery(query, ctx?.repoRoot) } = {}) {
  if (!ctx?.snapshot || !String(query).trim()) return null;
  return asPath ? whereForPath(ctx, query) : whereForText(ctx, query);
}
