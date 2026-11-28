import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson } from './json.mjs';

const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const IS_WIN = process.platform === 'win32';

export function pluginVersion() {
  return readJson(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json')).version;
}

export function toPosix(p) {
  return p.replace(/\\/g, '/');
}

export function toRepoRelative(repoRoot, filePath) {
  const root = toPosix(resolve(repoRoot)).replace(/\/+$/, '');
  const file = toPosix(resolve(filePath));
  const [a, b] = IS_WIN ? [root.toLowerCase(), file.toLowerCase()] : [root, file];
  if (b === a) return '';
  if (!b.startsWith(`${a}/`)) return null;
  return file.slice(root.length + 1);
}

export function findRepoRoot(cwd) {
  let dir = resolve(cwd);
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function gitDir(repoRoot) {
  const dotGit = join(repoRoot, '.git');
  try {
    if (statSync(dotGit).isFile()) {
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'));
      if (m) return resolve(repoRoot, m[1]);
    }
  } catch {}
  return dotGit;
}

function pluginName(pluginRoot) {
  const manifest = readJson(join(pluginRoot, '.claude-plugin', 'plugin.json'), null);
  return manifest && typeof manifest.name === 'string' && manifest.name ? manifest.name : 'system-ontology';
}

// Must match how Claude Code derives CLAUDE_PLUGIN_DATA for hooks, so CLI runs from Bash share the same directory.
export function dataDir({ env = process.env, pluginRoot = PLUGIN_ROOT, home = homedir() } = {}) {
  const given = env.CLAUDE_PLUGIN_DATA;
  if (given && given.trim() && !given.includes('${')) return given;
  const parts = toPosix(pluginRoot).replace(/\/+$/, '').split('/');
  let pluginsDir;
  let source;
  if (parts.length >= 5 && parts[parts.length - 4] === 'cache') {
    pluginsDir = parts.slice(0, parts.length - 4).join('/');
    source = `${pluginName(pluginRoot)}@${parts[parts.length - 3]}`;
  } else {
    const config = env.CLAUDE_CONFIG_DIR && env.CLAUDE_CONFIG_DIR.trim() ? env.CLAUDE_CONFIG_DIR : join(home, '.claude');
    pluginsDir = env.CLAUDE_CODE_PLUGIN_CACHE_DIR && env.CLAUDE_CODE_PLUGIN_CACHE_DIR.trim() ? env.CLAUDE_CODE_PLUGIN_CACHE_DIR : join(config, 'plugins');
    source = `${pluginName(pluginRoot)}@inline`;
  }
  return join(pluginsDir, 'data', source.replace(/[^a-zA-Z0-9\-_]/g, '-'));
}

const globCache = new Map();

function globToRegex(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

export function matchGlob(glob, posixPath) {
  const anchored = glob.startsWith('/');
  const pattern = anchored ? glob.slice(1) : glob;
  let re = globCache.get(pattern);
  if (!re) { re = globToRegex(pattern); globCache.set(pattern, re); }
  if (!anchored && !pattern.includes('/')) return re.test(posixPath.slice(posixPath.lastIndexOf('/') + 1));
  return re.test(posixPath);
}
