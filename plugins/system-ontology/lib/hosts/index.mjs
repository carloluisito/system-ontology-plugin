import { HostUnsupportedError, parseRepoUrl } from './common.mjs';
import { plainGit } from './git.mjs';
import { github } from './github.mjs';
import { gitlab } from './gitlab.mjs';

export { HostUnsupportedError };

const ADAPTERS = { github, gitlab, git: plainGit };

// Only the public hosts are inferred from a url; GitHub Enterprise or self-hosted GitLab must be declared in repos.json.
export function inferHostFromUrl(url) {
  const host = parseRepoUrl(url)?.host ?? '';
  if (host === 'github.com') return 'github';
  if (host.startsWith('gitlab.')) return 'gitlab';
  return null;
}

/**
 * The repos.json entry the map declared for `repoId`; older snapshots lack `repoHosts`, so it falls back to
 * `url` (default: the repo's manifest url) with the host inferred from it, `null` when it cannot be inferred.
 * @returns {{id: string, host: string|null, url: string, project?: string}|null}
 */
export function repoEntryFor(snapshot, repoId, { url } = {}) {
  const declared = snapshot?.repoHosts?.[repoId];
  if (declared?.host && declared.url) return { id: repoId, ...declared };
  const fallback = url || snapshot?.repos?.[repoId]?.repo?.url;
  if (typeof fallback !== 'string' || !fallback) return null;
  return { id: repoId, url: fallback, host: inferHostFromUrl(fallback) };
}

export function hostFor(repoEntry) {
  const adapter = ADAPTERS[repoEntry?.host];
  if (!adapter) throw new Error(`unknown host '${repoEntry?.host}' for repo '${repoEntry?.id}'`);
  return adapter;
}
