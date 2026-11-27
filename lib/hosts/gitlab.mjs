import { getAllPages, httpGet, lowerAll, parseManifest, parseRepoUrl, projectPath, runIssueCli } from './common.mjs';

function apiBaseFor(repoEntry, opts) {
  if (opts.apiBase) return opts.apiBase.replace(/\/+$/, '');
  const host = parseRepoUrl(repoEntry?.url)?.host;
  return !host || host === 'gitlab.com' ? 'https://gitlab.com/api/v4' : `https://${host}/api/v4`;
}

function headers(opts) {
  return opts.token ? { 'PRIVATE-TOKEN': opts.token } : {};
}

function projectBase(repoEntry, opts) {
  return `${apiBaseFor(repoEntry, opts)}/projects/${encodeURIComponent(projectPath(repoEntry))}`;
}

async function fetchManifest(repoEntry, opts = {}) {
  const { fetchImpl = fetch } = opts;
  try {
    const ref = repoEntry.defaultBranch ? `?ref=${encodeURIComponent(repoEntry.defaultBranch)}` : '';
    const url = `${projectBase(repoEntry, opts)}/repository/files/.ontology%2Fmanifest.json/raw${ref}`;
    const res = await httpGet(fetchImpl, url, headers(opts), opts.timeoutMs);
    return parseManifest(await res.text());
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function approvals({ repo, number }, opts = {}) {
  const { fetchImpl = fetch } = opts;
  const url = `${projectBase(repo, opts)}/merge_requests/${number}/approvals`;
  const res = await httpGet(fetchImpl, url, headers(opts), opts.timeoutMs);
  const data = await res.json();
  return lowerAll((data.approved_by ?? []).map((a) => a.user?.username));
}

async function teamMembers(team, opts = {}) {
  if (Array.isArray(team.members)) return lowerAll(team.members);
  const { fetchImpl = fetch } = opts;
  const group = (team.handle ?? '').replace(/^@/, '').replace(/\/+$/, '');
  if (!group) throw new Error(`team '${team.id}' has no members and no group handle`);
  const base = (opts.apiBase ?? 'https://gitlab.com/api/v4').replace(/\/+$/, '');
  const url = `${base}/groups/${encodeURIComponent(group)}/members/all?per_page=100`;
  const users = await getAllPages(fetchImpl, url, headers(opts), opts.timeoutMs);
  return lowerAll(users.map((u) => u.username));
}

async function prLabelsAndBody({ repo, number }, opts = {}) {
  const { fetchImpl = fetch } = opts;
  const res = await httpGet(fetchImpl, `${projectBase(repo, opts)}/merge_requests/${number}`, headers(opts), opts.timeoutMs);
  const mr = await res.json();
  return { labels: mr.labels ?? [], body: mr.description ?? '' };
}

async function createIssue({ repo, title, body }, { execImpl } = {}) {
  let slug;
  try {
    slug = projectPath(repo);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  return runIssueCli('glab', ['issue', 'create', '-R', slug, '--title', title, '--description', body], execImpl);
}

export const gitlab = { name: 'gitlab', fetchManifest, approvals, teamMembers, prLabelsAndBody, createIssue };
