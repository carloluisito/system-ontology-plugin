import { getAllPages, httpGet, lowerAll, parseManifest, parseRepoUrl, positiveInt, projectPath, runIssueCli } from './common.mjs';

const PUBLIC_ORIGIN = 'https://gitlab.com';

function apiBaseFor(repoEntry, opts) {
  if (opts.apiBase) return opts.apiBase.replace(/\/+$/, '');
  const host = parseRepoUrl(repoEntry?.url)?.host;
  return !host || host === 'gitlab.com' ? `${PUBLIC_ORIGIN}/api/v4` : `https://${host}/api/v4`;
}

function requestCtx(opts) {
  return {
    headers: {},
    auth: opts.token ? { 'PRIVATE-TOKEN': opts.token } : null,
    tokenOrigin: opts.tokenOrigin ?? PUBLIC_ORIGIN,
    timeoutMs: opts.timeoutMs,
  };
}

function projectBase(repoEntry, opts) {
  return `${apiBaseFor(repoEntry, opts)}/projects/${encodeURIComponent(projectPath(repoEntry))}`;
}

async function fetchManifest(repoEntry, opts = {}) {
  const { fetchImpl = fetch } = opts;
  try {
    const ref = repoEntry.defaultBranch ? `?ref=${encodeURIComponent(repoEntry.defaultBranch)}` : '';
    const url = `${projectBase(repoEntry, opts)}/repository/files/.ontology%2Fmanifest.json/raw${ref}`;
    const res = await httpGet(fetchImpl, url, requestCtx(opts));
    return parseManifest(await res.text());
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function approvals({ repo, number }, opts = {}) {
  const { fetchImpl = fetch } = opts;
  const url = `${projectBase(repo, opts)}/merge_requests/${positiveInt(number, 'MR number')}/approvals`;
  const res = await httpGet(fetchImpl, url, requestCtx(opts));
  const data = await res.json();
  return lowerAll((data.approved_by ?? []).map((a) => a.user?.username));
}

// opts.repo (a repo entry) or opts.apiBase selects a self-hosted API; the default is gitlab.com.
async function teamMembers(team, opts = {}) {
  if (Array.isArray(team.members)) return lowerAll(team.members);
  const { fetchImpl = fetch } = opts;
  const group = (team.handle ?? '').replace(/^@/, '').replace(/\/+$/, '');
  if (!group) throw new Error(`team '${team.id}' has no members and no group handle`);
  const url = `${apiBaseFor(opts.repo, opts)}/groups/${encodeURIComponent(group)}/members/all?per_page=100`;
  const users = await getAllPages(fetchImpl, url, requestCtx(opts));
  return lowerAll(users.map((u) => u.username));
}

async function prLabelsAndBody({ repo, number }, opts = {}) {
  const { fetchImpl = fetch } = opts;
  const url = `${projectBase(repo, opts)}/merge_requests/${positiveInt(number, 'MR number')}`;
  const res = await httpGet(fetchImpl, url, requestCtx(opts));
  const mr = await res.json();
  return { labels: mr.labels ?? [], body: mr.description ?? '', author: mr.author?.username?.toLowerCase() ?? null };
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
