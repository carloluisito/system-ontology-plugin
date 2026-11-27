import { getAllPages, httpGet, lowerAll, parseManifest, parseRepoUrl, projectPath, runIssueCli } from './common.mjs';

function apiBaseFor(repoEntry, opts) {
  if (opts.apiBase) return opts.apiBase.replace(/\/+$/, '');
  const host = parseRepoUrl(repoEntry?.url)?.host;
  return !host || host === 'github.com' ? 'https://api.github.com' : `https://${host}/api/v3`;
}

function headers(opts, accept = 'application/vnd.github+json') {
  const h = { Accept: accept, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'system-ontology' };
  if (opts.token) h.Authorization = `Bearer ${opts.token}`;
  return h;
}

function repoBase(repoEntry, opts) {
  return `${apiBaseFor(repoEntry, opts)}/repos/${projectPath(repoEntry)}`;
}

async function fetchManifest(repoEntry, opts = {}) {
  const { fetchImpl = fetch } = opts;
  try {
    const ref = repoEntry.defaultBranch ? `?ref=${encodeURIComponent(repoEntry.defaultBranch)}` : '';
    const url = `${repoBase(repoEntry, opts)}/contents/.ontology/manifest.json${ref}`;
    const res = await httpGet(fetchImpl, url, headers(opts, 'application/vnd.github.raw+json'), opts.timeoutMs);
    return parseManifest(await res.text());
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// COMMENTED and PENDING reviews do not change an earlier approval or change request.
const DECISIVE = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']);

async function approvals({ repo, number }, opts = {}) {
  const { fetchImpl = fetch } = opts;
  const url = `${repoBase(repo, opts)}/pulls/${number}/reviews?per_page=100`;
  const reviews = await getAllPages(fetchImpl, url, headers(opts), opts.timeoutMs);
  const latest = new Map();
  for (const r of reviews) {
    const login = r.user?.login?.toLowerCase();
    if (login && DECISIVE.has(r.state)) latest.set(login, r.state);
  }
  return [...latest].filter(([, state]) => state === 'APPROVED').map(([login]) => login);
}

async function teamMembers(team, opts = {}) {
  if (Array.isArray(team.members)) return lowerAll(team.members);
  const { fetchImpl = fetch } = opts;
  const m = /^@?([^/\s]+)\/([^/\s]+)$/.exec(team.handle ?? '');
  if (!m) throw new Error(`team '${team.id}' has no members and handle '${team.handle}' is not @org/slug`);
  const base = (opts.apiBase ?? 'https://api.github.com').replace(/\/+$/, '');
  const url = `${base}/orgs/${encodeURIComponent(m[1])}/teams/${encodeURIComponent(m[2])}/members?per_page=100`;
  const users = await getAllPages(fetchImpl, url, headers(opts), opts.timeoutMs);
  return lowerAll(users.map((u) => u.login));
}

async function prLabelsAndBody({ repo, number }, opts = {}) {
  const { fetchImpl = fetch } = opts;
  const res = await httpGet(fetchImpl, `${repoBase(repo, opts)}/pulls/${number}`, headers(opts), opts.timeoutMs);
  const pr = await res.json();
  return { labels: (pr.labels ?? []).map((l) => l.name), body: pr.body ?? '' };
}

async function createIssue({ repo, title, body }, { execImpl } = {}) {
  let slug;
  try {
    slug = projectPath(repo);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  return runIssueCli('gh', ['issue', 'create', '--repo', slug, '--title', title, '--body', body], execImpl);
}

export const github = { name: 'github', fetchManifest, approvals, teamMembers, prLabelsAndBody, createIssue };
