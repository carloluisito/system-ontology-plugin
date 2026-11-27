import { libraryOwner } from './rules.mjs';

const asArray = (v) => (Array.isArray(v) ? v : []);
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const GENERIC_TERMS = new Set([
  'util', 'utils', 'helper', 'helpers', 'common', 'index', 'main', 'test', 'tests', 'spec', 'mock',
  'type', 'types', 'data', 'model', 'service', 'handler', 'manager', 'impl', 'base', 'core', 'lib',
  'config', 'logger', 'client', 'server', 'app', 'constants', 'errors',
]);
const MIN_TERM_LENGTH = 3;

const ID = '[A-Za-z_$][\\w$]*';
const JS_MODS = '(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?';
const JS_RULES = [
  new RegExp(`^${JS_MODS}(?:async\\s+)?function\\s*\\*?\\s*(${ID})`),
  new RegExp(`^${JS_MODS}(?:abstract\\s+)?class\\s+(${ID})`),
  new RegExp(`^${JS_MODS}(?:const|let)\\s+(${ID})`),
  new RegExp(`^${JS_MODS}(?:const\\s+)?(?:interface|type|enum)\\s+(${ID})`),
];
const JS_EXPORT_LIST = /^export\s*\{([^}]*)\}\s*;?\s*$/;
const JS_IDENT = new RegExp(`^${ID}$`);
const JVM_MODS = '(?:(?:public|private|protected|internal|static|abstract|final|sealed|open|data|partial|enum|annotation|inline|value)\\s+)*';
const JVM_RULES = [
  new RegExp(`^\\s*${JVM_MODS}(?:class|interface|record)\\s+([A-Za-z_]\\w*)`),
  /^(?:(?:public|private|internal|inline|suspend|override|operator|infix|tailrec)\s+)*fun\s+(?:<[^>]*>\s*)?(?:[\w.<>?]+\.)?(\w+)\s*\(/,
];

const FAMILIES = [
  { exts: ['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts'], rules: JS_RULES, exportList: true },
  { exts: ['py'], rules: [/^(?:async\s+)?def\s+(\w+)/, /^class\s+(\w+)/] },
  { exts: ['go'], rules: [/^func\s+([A-Za-z_]\w*)/, /^type\s+([A-Za-z_]\w*)/] },
  { exts: ['java', 'kt', 'kts', 'cs'], rules: JVM_RULES },
  {
    exts: ['rs'],
    rules: [
      /^(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|const|unsafe)\s+)*fn\s+(\w+)/,
      /^(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait)\s+(\w+)/,
    ],
  },
];

function baseName(relPath) {
  return relPath.slice(relPath.lastIndexOf('/') + 1);
}

function familyFor(relPath) {
  const base = baseName(relPath);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return null;
  const ext = base.slice(dot + 1).toLowerCase();
  return FAMILIES.find((f) => f.exts.includes(ext)) ?? null;
}

export function fileStem(relPath) {
  const base = baseName(relPath);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

const isCommentLine = (line) => /^\s*(?:\/\/|#|\*|\/\*)/.test(line);

// Regex-based and line-oriented: skips lines that start with a comment marker, but not code inside
// multi-line block comments without a leading "*", string/template literals, or Python docstrings.
// Go methods, grouped `type (...)` blocks, and multi-line `export { ... }` lists are not recognised.
export function declaredNames(content, relPath) {
  const names = [];
  const family = familyFor(relPath);
  if (family) {
    for (const line of String(content).split(/\r?\n/)) {
      if (isCommentLine(line)) continue;
      for (const rule of family.rules) {
        const m = rule.exec(line);
        if (m) { names.push(m[1]); break; }
      }
      const list = family.exportList ? JS_EXPORT_LIST.exec(line) : null;
      if (list) {
        for (const part of list[1].split(',')) {
          const name = part.trim().split(/\s+as\s+/).pop();
          if (JS_IDENT.test(name) && name !== 'default') names.push(name);
        }
      }
    }
  }
  return [...new Set(names)];
}

export function extractDeclarations(content, relPath) {
  return [...new Set([...declaredNames(content, relPath), fileStem(relPath)])];
}

const TEST_FILE = /\.(?:test|spec)\.[^/]+$/i;
const TEST_DIRS = new Set(['__tests__', 'tests', 'test', 'fixtures', '__mocks__']);

export function isTestPath(relPath) {
  const parts = relPath.split('/');
  return TEST_FILE.test(parts[parts.length - 1]) || parts.slice(0, -1).some((p) => TEST_DIRS.has(p.toLowerCase()));
}

export function newDeclarations(oldContent, newContent, relPath) {
  const before = new Set(oldContent == null ? [] : extractDeclarations(oldContent, relPath));
  return extractDeclarations(newContent, relPath).filter((n) => !before.has(n));
}

function singularize(term) {
  if (term.length > 3 && term.endsWith('ies')) return `${term.slice(0, -3)}y`;
  if (term.length > 3 && term.endsWith('s')) return term.slice(0, -1);
  return term;
}

export function terms(name) {
  return String(name)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((t) => singularize(t.toLowerCase()));
}

const isUsableTerm = (t) => t.length >= MIN_TERM_LENGTH && !GENERIC_TERMS.has(t);

/** A name such as `config` or `Errors` that almost every repo declares, so it says nothing about where code belongs. */
export function isGenericName(name) {
  const lower = String(name).toLowerCase();
  return GENERIC_TERMS.has(lower) || GENERIC_TERMS.has(singularize(lower)) || GENERIC_TERMS.has(`${singularize(lower)}s`);
}

function containsRun(haystack, needle) {
  for (let i = 0; i + needle.length <= haystack.length; i++) {
    if (needle.every((t, j) => haystack[i + j] === t)) return true;
  }
  return false;
}

// A multi-word alias must appear as a contiguous run of terms, so "price tag" does not match a bare "tag".
function conceptKeys(concept) {
  const keys = [{ label: 'id', text: concept.id }, ...asArray(concept.aliases).map((text) => ({ label: 'alias', text }))];
  return keys
    .map((k) => ({ ...k, terms: terms(k.text) }))
    .filter((k) => k.terms.some(isUsableTerm) && (k.terms.length > 1 || isUsableTerm(k.terms[0])));
}

function conceptHome(concept, rules) {
  if (concept.home) return { repo: concept.home.repo, path: concept.home.path };
  const rule = asArray(rules?.canonicalHomes).find((r) => r.concept === concept.id);
  return rule ? { repo: rule.repo, path: rule.repoPath ?? '' } : null;
}

export function libraryHomePath(libraryId, ctx) {
  const path = asArray(ctx.index.libraryById(libraryId)?.publicPaths)[0];
  return typeof path === 'string' ? path.replace(/\*.*$/, '') : '';
}

// Symbol name -> publishing libraries, in repo-id order then duplication-rule order (first wins).
function symbolOwners(ctx) {
  const owners = new Map();
  const add = (name, repo, library) => {
    if (!owners.has(name)) owners.set(name, []);
    owners.get(name).push({ repo, library });
  };
  const repos = ctx.snapshot.repos ?? {};
  for (const repo of Object.keys(repos).sort(byText)) {
    const publishes = asArray(repos[repo]?.publishes);
    for (const library of asArray(repos[repo]?.libraries)) {
      if (!library.apiFile) continue;
      const contracts = publishes.filter((c) => c.kind === 'lib-api' && asArray(c.sources).includes(library.apiFile));
      for (const contract of contracts) {
        for (const element of asArray(contract.elements)) {
          if (element.startsWith('symbol:')) add(element.slice('symbol:'.length), repo, library.id);
        }
      }
    }
  }
  for (const rule of asArray(ctx.snapshot.rules?.duplication)) {
    for (const name of asArray(rule.symbols)) add(name, libraryOwner(rule.library, ctx), rule.library);
  }
  return owners;
}

/**
 * `symbolOnly` names (a file stem, which is a weak signal) may match shared library symbols exactly
 * but never glossary concepts.
 */
export function matchMeaning(repoId, names, ctx, { symbolOnly = [] } = {}) {
  const sortedNames = [...new Set(names)].sort(byText);
  const found = new Map();
  const record = (match) => {
    const key = `${match.kind}:${match.id}`;
    if (!found.has(key)) found.set(key, match);
  };

  const owners = symbolOwners(ctx);
  for (const name of sortedNames) {
    const owner = owners.get(name)?.find((o) => o.repo !== repoId);
    if (owner) {
      record({ kind: 'symbol', id: name, home: { repo: owner.repo, path: libraryHomePath(owner.library, ctx) }, via: `symbol:${name}` });
    }
  }

  const weak = new Set(symbolOnly);
  const nameTerms = sortedNames.filter((name) => !weak.has(name)).map((name) => ({ name, terms: terms(name) }));
  for (const concept of asArray(ctx.snapshot.glossary?.concepts)) {
    const home = conceptHome(concept, ctx.snapshot.rules);
    if (!home || home.repo === repoId) continue;
    const keys = conceptKeys(concept);
    for (const { name, terms: nameT } of nameTerms) {
      const key = keys.find((k) => containsRun(nameT, k.terms));
      if (key) {
        record({ kind: 'concept', id: concept.id, home, via: `${key.label}:${key.text} in ${name}` });
        break;
      }
    }
  }

  return [...found.values()].sort((a, b) => byText(a.kind, b.kind) || byText(a.id, b.id));
}
