import { matchGlob } from './paths.mjs';

const asArray = (v) => (Array.isArray(v) ? v : []);

export function libraryOwner(library, ctx) {
  return ctx.index.libraryRepo(library) ?? library;
}

export function canonicalHomeFor(repoId, relPath, ctx) {
  for (const rule of asArray(ctx.snapshot.rules?.canonicalHomes)) {
    if (rule.repo === repoId) continue;
    if (asArray(rule.paths).some((glob) => matchGlob(glob, relPath))) {
      return { rule, repo: rule.repo, repoPath: rule.repoPath ?? '', concept: rule.concept ?? null };
    }
  }
  return null;
}

export function duplicationFor(repoId, relPath, ctx) {
  const baseName = relPath.slice(relPath.lastIndexOf('/') + 1);
  for (const rule of asArray(ctx.snapshot.rules?.duplication)) {
    if (libraryOwner(rule.library, ctx) === repoId) continue;
    if (asArray(rule.paths).some((glob) => matchGlob(glob, relPath))) return { library: rule.library, matched: 'path' };
    if (asArray(rule.fileNames).some((glob) => matchGlob(glob, baseName))) return { library: rule.library, matched: 'fileName' };
  }
  return null;
}
