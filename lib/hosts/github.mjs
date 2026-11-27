import { getAllPages, httpGet, lowerAll, parseManifest, parseRepoUrl, positiveInt, projectPath, runIssueCli } from './common.mjs';

const PUBLIC_API = 'https://api.github.com';

function apiBaseFor(repoEntry, opts) {
  if (opts.apiBase) return opts.apiBase.replace(/\/+$/, '');
  const host = parseRepoUrl(repoEntry?.url)?.host;
  return !host || host === 'github.com' ? PUBLIC_API : `https://${host}/api/v3`;
}

function requestCtx(opts, accept = 'application/vnd.github+json') {
  return {
    headers: { Accept: accept, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'system-ontology' },
    auth: opts.token ? { Authorization: `Bearer ${opts.token}` } : null,
    tokenOrigin: opts.tokenOrigin ?? PUBLIC_API,
    timeoutMs: opts.timeoutMs,
  };
}

function ownerRepo(repoEntry) {
  const segments = projectPath(repoEntry).split('/');
  if (segments.length !== 2 || segments.some((s) => !s)) {
    throw new Error(`GitHub repo '${repoEntry.id}' must be owner/name, got '${projectPath(repoEntry)}'`);
  }
  return segments;
}

function repoBase(repoEntry, opts) {
  const [owner, name] = ownerRepo(repoEntry);
  return `${apiBaseFor(repoEntry, opts)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

async function fetchManifest(repoEntry, opts = {}) {
  const { fetchImpl = fetch } = opts;
  try {
    const ref = repoEntry.defaultBranch ? `?ref=${encodeURIComponent(repoEntry.defaultBranch)}` : '';
    const url = `${repoBase(repoEntry, opts)}/contents/.ontology/manifest.json${ref}`;
    const res = await httpGet(fetchImpl, url, requestCtx(opts, 'application/vnd.github.raw+json'));
    return parseManifest(await res.text());
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// COMMENTED and PENDING reviews do not change an earlier approval or change request.
const DECISIVE = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']);

async function approvals({ repo, number }, opts = {}) {
  const { fetchImpl = fetch } = opts;
  const url = `${repoBase(repo, opts)}/pulls/${positiveInt(number, 'PR number')}/reviews?per_page=100`;
  const reviews = await getAllPages(fetchImpl, url, requestCtx(opts));
  const latest = new Map();
  for (const r of reviews) {
    const login = r.user?.login?.toLowerCase();
    if (login && DECISIVE.has(r.state)) latest.set(login, r.state);
  }
  return [...latest].filter(([, state]) => state === 'APPROVED').map(([login]) => login);
}

// opts.repo (a repo entry) or opts.apiBase selects a GitHub Enterprise API; the default is github.com.
async function teamMembers(team, opts = {}) {
  if (Array.isArray(team.members)) return lowerAll(team.members);
  const { fetchImpl = fetch } = opts;
  const m = /^@?([^/\s]+)\/([^/\s]+)$/.exec(team.handle ?? '');
  if (!m) throw new Error(`team '${team.id}' has no members and handle '${team.handle}' is not @org/slug`);
  const url = `${apiBaseFor(opts.repo, opts)}/orgs/${encodeURIComponent(m[1])}/teams/${encodeURIComponent(m[2])}/members?per_page=100`;
  const users = await getAllPages(fetchImpl, url, requestCtx(opts));
  return lowerAll(users.map((u) => u.login));
}

async function prLabelsAndBody({ repo, number }, opts = {}) {
  const { fetchImpl = fetch } = opts;
  const url = `${repoBase(repo, opts)}/pulls/${positiveInt(number, 'PR number')}`;
  const res = await httpGet(fetchImpl, url, requestCtx(opts));
  const pr = await res.json();
  return { labels: (pr.labels ?? []).map((l) => l.name), body: pr.body ?? '', author: pr.user?.login?.toLowerCase() ?? null };
}

async function createIssue({ repo, title, body }, { execImpl } = {}) {
  let slug;
  try {
    slug = ownerRepo(repo).join('/');
  } catch (err) {
    return { ok: false, error: err.message };
  }
  return runIssueCli('gh', ['issue', 'create', '--repo', slug, '--title', title, '--body', body], execImpl);
}

export const github = { name: 'github', fetchManifest, approvals, teamMembers, prLabelsAndBody, createIssue };
