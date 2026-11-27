import { spawnSync } from 'node:child_process';
import { loadSchema, validate } from '../schema.mjs';

export class HostUnsupportedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'HostUnsupportedError';
  }
}

const DEFAULT_TIMEOUT_MS = 15000;
const MAX_PAGES = 50;

export function parseRepoUrl(url) {
  if (typeof url !== 'string') return null;
  let host;
  let path;
  const scp = /^[\w.-]+@([^:/]+):(.+)$/.exec(url);
  if (scp) {
    host = scp[1];
    path = scp[2];
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    try {
      const u = new URL(url);
      host = u.protocol === 'http:' || u.protocol === 'https:' ? u.host : u.hostname;
      path = decodeURIComponent(u.pathname);
    } catch {
      return null;
    }
  } else {
    return null;
  }
  path = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
  if (!path) return null;
  return { host: host.toLowerCase(), path };
}

export function projectPath(repoEntry) {
  const path = repoEntry.project ?? parseRepoUrl(repoEntry.url)?.path;
  if (!path) throw new Error(`cannot determine project path for repo '${repoEntry.id}' from '${repoEntry.url}'`);
  return path;
}

export function parseManifest(text) {
  let manifest;
  try {
    manifest = JSON.parse(text.replace(/^﻿/, ''));
  } catch (err) {
    return { ok: false, error: `invalid manifest: not valid JSON (${err.message})` };
  }
  const r = validate(manifest, loadSchema('manifest'));
  if (!r.ok) return { ok: false, error: `invalid manifest: ${r.errors.slice(0, 3).join('; ')}` };
  return { ok: true, manifest };
}

export async function httpGet(fetchImpl, url, headers, timeoutMs = DEFAULT_TIMEOUT_MS) {
  let res;
  try {
    res = await fetchImpl(url, { method: 'GET', headers, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new Error(`GET ${url} failed: ${err?.message ?? err}`);
  }
  if (!res.ok) throw new Error(`GET ${url} failed: HTTP ${res.status}`);
  return res;
}

function nextUrl(res, currentUrl) {
  const current = new URL(currentUrl);
  const link = res.headers?.get?.('link');
  if (link) {
    for (const part of link.split(',')) {
      const m = /<([^>]+)>\s*;\s*rel="?next"?/.exec(part);
      if (!m) continue;
      const next = new URL(m[1], current);
      // Never forward credentials to another origin.
      return next.origin === current.origin ? next.href : null;
    }
  }
  const page = res.headers?.get?.('x-next-page');
  if (page) {
    current.searchParams.set('page', page);
    return current.href;
  }
  return null;
}

export async function getAllPages(fetchImpl, url, headers, timeoutMs) {
  const items = [];
  let next = url;
  for (let i = 0; next && i < MAX_PAGES; i++) {
    const res = await httpGet(fetchImpl, next, headers, timeoutMs);
    const page = await res.json();
    if (Array.isArray(page)) items.push(...page);
    next = nextUrl(res, next);
  }
  return items;
}

export function defaultExec(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 60000 });
  if (r.error?.code === 'ENOENT') return { code: -1, stdout: '', stderr: String(r.error.message), missing: true };
  if (r.error) return { code: -1, stdout: r.stdout ?? '', stderr: String(r.error.message) };
  return { code: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

export async function runIssueCli(cmd, args, execImpl = defaultExec) {
  let r;
  try {
    r = await execImpl(cmd, args);
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: false, error: `${cmd} not installed` };
    return { ok: false, error: String(err?.message ?? err) };
  }
  if (r.missing || r.error?.code === 'ENOENT') return { ok: false, error: `${cmd} not installed` };
  if (r.code !== 0) return { ok: false, error: (r.stderr ?? '').trim() || `${cmd} exited with code ${r.code}` };
  const lines = (r.stdout ?? '').trim().split(/\r?\n/).filter(Boolean);
  return { ok: true, url: lines.at(-1) ?? '' };
}

export function lowerAll(names) {
  return names.filter((n) => typeof n === 'string').map((n) => n.toLowerCase());
}
