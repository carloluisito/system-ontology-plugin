import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripBom } from '../json.mjs';
import { toPosix } from '../paths.mjs';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'vendor', 'target', 'dist', 'build', '.venv']);

const dep = (ecosystem, pkg) => ({ ecosystem, package: pkg });
const pep503 = (name) => name.toLowerCase().replace(/[-_.]+/g, '-');
const pep508Name = (spec) => /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(spec)?.[1] ?? null;
const stripXmlComments = (text) => text.replace(/<!--[\s\S]*?-->/g, '');

function npmDeps(text) {
  let pkg;
  try {
    pkg = JSON.parse(text);
  } catch {
    return [];
  }
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return [];
  const out = [];
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
    const block = pkg[field];
    if (block && typeof block === 'object' && !Array.isArray(block)) for (const name of Object.keys(block)) out.push(dep('npm', name));
  }
  return out;
}

function goDeps(text) {
  const out = [];
  let inBlock = false;
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = raw.replace(/\/\/.*$/, '').trim();
    if (!line) continue;
    let spec = null;
    if (inBlock) {
      if (line === ')') inBlock = false;
      else spec = line;
    } else if (/^require\s*\($/.test(line)) inBlock = true;
    else {
      const m = /^require\s+(.+)$/.exec(line);
      if (m) spec = m[1];
    }
    const mod = spec && /^["`]?([^\s"`]+)["`]?\s+\S+/.exec(spec)?.[1];
    if (mod) out.push(dep('go', mod));
  }
  return out;
}

function mavenDeps(text) {
  const out = [];
  const tag = (block, name) => new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`).exec(block)?.[1];
  for (const [, body] of stripXmlComments(text).matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)) {
    const own = body.replace(/<exclusions>[\s\S]*?<\/exclusions>/g, '');
    const group = tag(own, 'groupId');
    const artifact = tag(own, 'artifactId');
    if (!group || !artifact || group.includes('${') || artifact.includes('${')) continue;
    out.push(dep('maven', `${group}:${artifact}`));
  }
  return out;
}

function gradleDeps(text) {
  const src = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
  const out = [];
  for (const [, group, artifact] of src.matchAll(/["']([A-Za-z][A-Za-z0-9_.-]*):([A-Za-z0-9_.-]+)(?::[^"'\s]*)?["']/g)) out.push(dep('gradle', `${group}:${artifact}`));
  return out;
}

function requirementsDeps(text) {
  const out = [];
  for (const raw of text.replace(/\\\r?\n/g, ' ').split(/\r\n|\r|\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, '').trim();
    if (!line || line.startsWith('-')) continue;
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?=\s|\[|[=<>!~;@]|$)/.exec(line);
    if (m) out.push(dep('pypi', pep503(m[1])));
  }
  return out;
}

// Returns the line with strings and trailing comment removed, plus the bracket depth after it.
function scanToml(line, depth) {
  let quote = null;
  let bare = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === '\\' && quote === '"') i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '#') break;
    else {
      bare += c;
      if (c === '[' || c === '{') depth++;
      else if (c === ']' || c === '}') depth--;
    }
  }
  return { bare, depth };
}

function quotedStrings(text) {
  const out = [];
  let quote = null;
  let cur = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\' && quote === '"') cur += text[++i] ?? '';
      else if (c === quote) { out.push(cur); quote = null; cur = ''; } else cur += c;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '#') while (i < text.length && text[i] !== '\n') i++;
  }
  return out;
}

// Each entry is a top-level `key = value`; multi-line values are folded into value.
function tomlSections(text) {
  const sections = [{ name: '', entries: [] }];
  let depth = 0;
  let open = null;
  for (const raw of text.split(/\r\n|\r|\n/)) {
    if (depth > 0) {
      if (open) open.value += `\n${raw}`;
      depth = scanToml(raw, depth).depth;
      continue;
    }
    const header = /^\s*(\[\[?)\s*([^[\]]+?)\s*\]\]?\s*(?:#.*)?$/.exec(raw);
    if (header) {
      sections.push({ name: (header[1] === '[[' ? '[[' : '') + header[2].replace(/["'\s]/g, ''), entries: [] });
      continue;
    }
    const kv = /^\s*("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_.-]+)\s*=\s*(.*)$/.exec(raw);
    if (!kv) continue;
    const key = /^["']/.test(kv[1]) ? kv[1].slice(1, -1) : kv[1];
    open = { key, bare: !/^["']/.test(kv[1]), value: kv[2] };
    sections[sections.length - 1].entries.push(open);
    depth = scanToml(kv[2], 0).depth;
  }
  return sections;
}

function pyprojectDeps(text) {
  const out = [];
  for (const { name, entries } of tomlSections(text)) {
    if (name === 'project') {
      const entry = entries.find((e) => e.key === 'dependencies');
      for (const spec of entry ? quotedStrings(entry.value) : []) {
        const pkg = pep508Name(spec);
        if (pkg) out.push(dep('pypi', pep503(pkg)));
      }
    } else if (name === 'tool.poetry.dependencies') {
      for (const { key } of entries) if (key.toLowerCase() !== 'python') out.push(dep('pypi', pep503(key)));
    } else if (name.startsWith('tool.poetry.dependencies.')) {
      const key = name.slice('tool.poetry.dependencies.'.length);
      if (key.toLowerCase() !== 'python') out.push(dep('pypi', pep503(key)));
    }
  }
  return out;
}

function csprojDeps(text) {
  const out = [];
  for (const [, , name] of stripXmlComments(text).matchAll(/<PackageReference\b[^>]*?\bInclude\s*=\s*(["'])([^"']+)\1/g)) out.push(dep('nuget', name));
  return out;
}

function cargoDeps(text) {
  const out = [];
  const renamed = (value) => /\bpackage\s*=\s*["']([^"']+)["']/.exec(value)?.[1];
  for (const { name, entries } of tomlSections(text)) {
    if (name === 'dependencies') {
      for (const { key, bare, value } of entries) out.push(dep('cargo', renamed(value) ?? (bare ? key.split('.')[0] : key)));
    } else if (name.startsWith('dependencies.')) {
      const pkg = entries.find((e) => e.key === 'package');
      out.push(dep('cargo', (pkg && quotedStrings(pkg.value)[0]) || name.slice('dependencies.'.length)));
    }
  }
  return out;
}

function parserFor(base) {
  switch (base) {
    case 'package.json': return npmDeps;
    case 'go.mod': return goDeps;
    case 'pom.xml': return mavenDeps;
    case 'build.gradle':
    case 'build.gradle.kts': return gradleDeps;
    case 'requirements.txt': return requirementsDeps;
    case 'pyproject.toml': return pyprojectDeps;
    case 'Cargo.toml': return cargoDeps;
    default: return base.endsWith('.csproj') ? csprojDeps : null;
  }
}

export function extractDepsFromFile(relPath, text) {
  const posix = toPosix(relPath);
  const parse = parserFor(posix.slice(posix.lastIndexOf('/') + 1));
  return parse ? parse(stripBom(text)) : [];
}

function listDir(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

export function extractDeps(repoRoot) {
  const dirs = [''];
  for (const e of listDir(repoRoot)) if (e.isDirectory() && !SKIP_DIRS.has(e.name)) dirs.push(e.name);
  const seen = new Map();
  for (const rel of dirs) {
    for (const e of listDir(join(repoRoot, rel))) {
      if (!e.isFile() || !parserFor(e.name)) continue;
      let text;
      try {
        text = readFileSync(join(repoRoot, rel, e.name), 'utf8');
      } catch {
        continue;
      }
      for (const d of extractDepsFromFile(rel ? `${rel}/${e.name}` : e.name, text)) seen.set(`${d.ecosystem}\0${d.package}`, d);
    }
  }
  return [...seen.values()].sort((a, b) => (a.ecosystem < b.ecosystem ? -1 : a.ecosystem > b.ecosystem ? 1 : a.package < b.package ? -1 : a.package > b.package ? 1 : 0));
}
