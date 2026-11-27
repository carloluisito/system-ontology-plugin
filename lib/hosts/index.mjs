import { HostUnsupportedError } from './common.mjs';
import { plainGit } from './git.mjs';
import { github } from './github.mjs';
import { gitlab } from './gitlab.mjs';

export { HostUnsupportedError };

const ADAPTERS = { github, gitlab, git: plainGit };

export function hostFor(repoEntry) {
  const adapter = ADAPTERS[repoEntry?.host];
  if (!adapter) throw new Error(`unknown host '${repoEntry?.host}' for repo '${repoEntry?.id}'`);
  return adapter;
}
