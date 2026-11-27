import { libraryHomePath, matchMeaning } from './meaning.mjs';
import { toPosix } from './paths.mjs';
import { canonicalHomeFor, duplicationFor, libraryOwner } from './rules.mjs';

export function isPathQuery(query) {
  const q = String(query).trim();
  return !/\s/.test(q) && (/[\\/]/.test(q) || /\.[A-Za-z0-9]+$/.test(q));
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
 * Path queries are repo-relative and use the canonical-home then duplication rules; anything else is
 * matched against glossary concepts, aliases and shared library symbols.
 * @returns {{repo: string, path: string, reason: string, concept?: string}|null}
 */
export function where(ctx, query) {
  if (!ctx?.snapshot || !String(query).trim()) return null;
  return isPathQuery(query) ? whereForPath(ctx, query) : whereForText(ctx, query);
}
