import { spawnSync } from 'node:child_process';
import { toPosix } from './paths.mjs';

export function git(args, { cwd, timeoutMs = 8000, env } = {}) {
  const r = spawnSync('git', args, {
    cwd,
    env: env ? { ...process.env, ...env } : undefined,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) return { ok: false, stdout: r.stdout ?? '', stderr: String(r.error.message), code: r.status ?? -1 };
  return { ok: r.status === 0, stdout: r.stdout ?? '', stderr: r.stderr ?? '', code: r.status ?? -1 };
}

export function showFile(cwd, ref, relPath) {
  const r = git(['show', `${ref}:${toPosix(relPath)}`], { cwd });
  return r.ok ? r.stdout : null;
}
