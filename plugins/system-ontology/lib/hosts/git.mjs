import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git as defaultGit } from '../git.mjs';
import { HostUnsupportedError, lowerAll, parseManifest } from './common.mjs';

const NO_PROMPT_ENV = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };

async function fetchManifest(repoEntry, { gitImpl = defaultGit, timeoutMs = 30000 } = {}) {
  let tmp;
  try {
    tmp = mkdtempSync(join(tmpdir(), 'so-clone-'));
    const dest = join(tmp, 'repo');
    const args = ['clone', '--depth', '1'];
    if (repoEntry.defaultBranch) args.push('--branch', repoEntry.defaultBranch);
    args.push('--', repoEntry.url, dest);
    const r = await gitImpl(args, { timeoutMs, env: NO_PROMPT_ENV });
    if (!r.ok) return { ok: false, error: `git clone failed: ${(r.stderr ?? '').trim() || `exit ${r.code}`}` };
    let text;
    try {
      text = readFileSync(join(dest, '.ontology', 'manifest.json'), 'utf8');
    } catch {
      return { ok: false, error: 'manifest not found at .ontology/manifest.json' };
    }
    return parseManifest(text);
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    if (tmp) {
      try {
        rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
      } catch {}
    }
  }
}

async function approvals() {
  throw new HostUnsupportedError('approvals unavailable on plain git');
}

async function teamMembers(team) {
  if (Array.isArray(team.members)) return lowerAll(team.members);
  throw new HostUnsupportedError('team membership unavailable on plain git');
}

async function prLabelsAndBody() {
  throw new HostUnsupportedError('PR labels and body unavailable on plain git');
}

async function createIssue() {
  throw new HostUnsupportedError('issue creation unavailable on plain git');
}

export const plainGit = { name: 'git', fetchManifest, approvals, teamMembers, prLabelsAndBody, createIssue };
