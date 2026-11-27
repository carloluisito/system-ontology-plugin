import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { git } from '../git.mjs';
import { readJson, stableJson } from '../json.mjs';
import { matchGlob, toPosix } from '../paths.mjs';
import { parseYaml } from '../yaml.mjs';
import { extractLibApi } from '../diff/libapi.mjs';
import { findCodeowners } from './codeowners.mjs';
import { extractDeps } from './deps.mjs';
import { extractEvents } from './jsonschema.mjs';
import { extractOpenApi, loadSpec } from './openapi.mjs';
import { extractProto, parseProto } from './proto.mjs';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'vendor', 'dist', 'build']);
const EXTS = ['yaml', 'yml', 'json'];
// Name globs are loose (`admin-openapi.yaml`), so a marker key keeps unrelated JSON/YAML from becoming a contract.
const DETECTORS = [
  ['http', ['openapi', 'swagger'], EXTS.map((e) => `**/*openapi*.${e}`)],
  ['http', ['openapi', 'swagger'], EXTS.map((e) => `**/*swagger*.${e}`)],
  ['grpc', null, ['**/*.proto']],
  ['event', ['asyncapi'], EXTS.map((e) => `**/*asyncapi*.${e}`)],
  ['event', null, ['**/*.schema.json']],
];

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sortedUnique = (list) => [...new Set(list)].sort(cmp);
const isExtracted = (entry) => entry.source === 'extracted';

class NotASpec extends Error {}

function walk(repoRoot, dir = '') {
  const out = [];
  let entries;
  try {
    entries = readdirSync(join(repoRoot, dir), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) out.push(...walk(repoRoot, rel));
    } else if (e.isFile()) out.push(rel);
  }
  return out;
}

export function detectContracts(repoRoot) {
  const found = [];
  for (const rel of walk(repoRoot).sort(cmp)) {
    const hit = DETECTORS.find(([, , globs]) => globs.some((g) => matchGlob(g, rel)));
    if (hit) found.push({ kind: hit[0], sources: [rel], ...(hit[1] ? { marker: hit[1] } : {}) });
  }
  return found;
}

export function kebab(text) {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function contractStem(relPath) {
  const name = basename(toPosix(relPath)).replace(/\.(ya?ml|json|proto)$/i, '').replace(/\.schema$/i, '');
  return kebab(name) || 'contract';
}

function parseDoc(text, relPath) {
  const stripped = text.replace(/^﻿/, '');
  return /\.json$/i.test(relPath) ? JSON.parse(stripped) : parseYaml(stripped);
}

function requireMarker(doc, marker) {
  if (marker && !(doc && typeof doc === 'object' && marker.some((k) => k in doc))) throw new NotASpec();
}

function extractSource(kind, text, relPath, marker) {
  switch (kind) {
    case 'http': {
      const spec = loadSpec(text, relPath);
      requireMarker(spec, marker);
      return extractOpenApi(spec);
    }
    case 'grpc':
      return extractProto(parseProto(text));
    case 'event': {
      const doc = parseDoc(text, relPath);
      requireMarker(doc, marker);
      return extractEvents(doc, relPath);
    }
    case 'lib-api':
      return { elements: extractLibApi(parseDoc(text, relPath)).elements, elementSchemas: {} };
    default:
      throw new Error(`unknown contract kind '${kind}'`);
  }
}

function readFailure(err) {
  if (!err.code) return err.message;
  return err.code === 'ENOENT' ? 'file not found' : `cannot read file (${err.code})`;
}

// Returns null when any source fails, so a half-parsed contract never replaces its previous elements.
function extractContract(repoRoot, kind, sources, marker, warnings) {
  const elements = [];
  const schemas = new Map();
  let failed = false;
  for (const rel of sources) {
    try {
      const text = readFileSync(join(repoRoot, rel), 'utf8');
      const r = extractSource(kind, text, rel, marker);
      elements.push(...r.elements);
      for (const [el, names] of Object.entries(r.elementSchemas ?? {})) mergeSchemas(schemas, el, names);
    } catch (err) {
      failed = true;
      if (!(err instanceof NotASpec)) warnings.push(`${rel}: ${readFailure(err)}`);
    }
  }
  return failed ? null : { elements: sortedUnique(elements), schemas };
}

function mergeSchemas(map, element, names) {
  const set = map.get(element) ?? new Set();
  for (const n of names) set.add(n);
  map.set(element, set);
}

function remoteUrl(repoRoot) {
  const r = git(['remote', 'get-url', 'origin'], { cwd: repoRoot });
  return r.ok ? r.stdout.trim() : '';
}

function extractedDependsOn(repoRoot, prev, knownLibraries, defaultService) {
  const libByPackage = new Map();
  for (const lib of [...knownLibraries, ...(prev?.libraries ?? [])]) {
    for (const p of lib.packages) {
      const key = `${p.ecosystem}\0${p.name}`;
      if (!libByPackage.has(key)) libByPackage.set(key, lib.id);
    }
  }
  const prevDeps = prev?.dependsOn ?? [];
  const keyOf = (d) => `${d.ecosystem}\0${d.package}`;
  const manualKeys = new Set(prevDeps.filter((d) => !isExtracted(d)).map(keyOf));
  const prevExtracted = new Map(prevDeps.filter(isExtracted).map((d) => [keyOf(d), d]));
  const out = [];
  for (const d of extractDeps(repoRoot)) {
    const key = keyOf(d);
    if (manualKeys.has(key)) continue;
    const before = prevExtracted.get(key);
    const library = libByPackage.get(key) ?? before?.library;
    if (!library && !before) continue;
    const service = before?.service ?? defaultService;
    out.push({
      ...(library ? { library } : {}),
      ecosystem: d.ecosystem,
      package: d.package,
      ...(service ? { service } : {}),
      source: 'extracted',
    });
  }
  return out;
}

/**
 * Rebuilds a repo manifest from its artifacts. Entries marked `source: 'manual'` and all `consumes`
 * (no extractor produces them) pass through untouched. Contract ids, policy, formerly and service
 * survive from `existing`. Parse failures become warnings and the contract keeps its previous elements.
 * @param {string} repoRoot
 * @param {object|null} existing
 * @param {{knownLibraries?: {id: string, packages: {ecosystem: string, name: string}[]}[]}} [options]
 * @returns {{manifest: object, warnings: string[], sourceErrors: {id: string, detail: string}[]}}
 */
export function extractRepo(repoRoot, existing, { knownLibraries = [] } = {}) {
  const warnings = [];
  const sourceErrors = [];
  const prev = existing ?? null;
  const config = readJson(join(repoRoot, '.ontology', 'config.json'), null);
  const repoId = prev?.repo?.id ?? config?.repoId ?? (kebab(basename(repoRoot)) || 'repo');
  const repo = { id: repoId, url: prev?.repo?.url ?? remoteUrl(repoRoot), kind: prev?.repo?.kind ?? 'service' };
  const defaultService = prev?.services?.length === 1 ? prev.services[0].id : undefined;
  const prevSchemas = prev?.elementSchemas ?? {};

  const schemas = new Map();
  const keepPrevSchemas = (elements) => {
    for (const el of elements) if (Object.hasOwn(prevSchemas, el)) mergeSchemas(schemas, el, prevSchemas[el]);
  };

  const prevPublishes = prev?.publishes ?? [];
  const usedSources = new Set(prevPublishes.flatMap((p) => p.sources));
  const usedIds = new Set(prevPublishes.map((p) => p.id));

  // Failures on a contract's own sources are recorded so `check` can treat a stale manifest as drift.
  const extractTracked = (id, kind, sources, marker) => {
    const errors = [];
    const r = extractContract(repoRoot, kind, sources, marker, errors);
    warnings.push(...errors);
    if (errors.length) sourceErrors.push({ id, detail: `source unreadable: ${errors.join('; ')}` });
    return r;
  };

  const publishes = prevPublishes.map((entry) => {
    if (!isExtracted(entry)) {
      keepPrevSchemas(entry.elements);
      return entry;
    }
    const r = extractTracked(entry.id, entry.kind, entry.sources, null);
    if (!r) {
      keepPrevSchemas(entry.elements);
      return entry;
    }
    for (const [el, names] of r.schemas) mergeSchemas(schemas, el, names);
    return { ...entry, elements: r.elements };
  });

  for (const lib of prev?.libraries ?? []) {
    if (!lib.apiFile || usedSources.has(lib.apiFile)) continue;
    const base = `${repoId}/${kebab(lib.id)}-api`;
    let id = base;
    for (let n = 2; usedIds.has(id); n++) id = `${base}-${n}`;
    usedIds.add(id);
    usedSources.add(lib.apiFile);
    const r = extractTracked(id, 'lib-api', [lib.apiFile], null);
    if (!r) continue;
    publishes.push({ id, kind: 'lib-api', sources: [lib.apiFile], elements: r.elements, source: 'extracted' });
  }

  for (const c of detectContracts(repoRoot)) {
    if (c.sources.some((s) => usedSources.has(s))) continue;
    const r = extractContract(repoRoot, c.kind, c.sources, c.marker, warnings);
    if (!r) continue;
    const base = `${repoId}/${contractStem(c.sources[0])}`;
    let id = base;
    for (let n = 2; usedIds.has(id); n++) id = `${base}-${n}`;
    usedIds.add(id);
    for (const [el, names] of r.schemas) mergeSchemas(schemas, el, names);
    publishes.push({
      id,
      kind: c.kind,
      ...(defaultService ? { service: defaultService } : {}),
      sources: c.sources,
      elements: r.elements,
      source: 'extracted',
    });
  }

  const codeowners = findCodeowners(repoRoot);
  const elementSchemas = {};
  for (const el of [...schemas.keys()].sort(cmp)) elementSchemas[el] = [...schemas.get(el)].sort(cmp);

  const manifest = {
    schemaVersion: 1,
    repo,
    ...(prev?.services ? { services: prev.services } : {}),
    publishes,
    consumes: prev?.consumes ?? [],
    dependsOn: [
      ...(prev?.dependsOn ?? []).filter((d) => !isExtracted(d)),
      ...extractedDependsOn(repoRoot, prev, knownLibraries, defaultService),
    ],
    ...(prev?.libraries ? { libraries: prev.libraries } : {}),
    ...(prev?.dataStores ? { dataStores: prev.dataStores } : {}),
    owners: (codeowners?.entries ?? []).map(({ pattern, owners }) => ({ pattern, owners })),
    elementSchemas,
  };
  return { manifest, warnings, sourceErrors };
}

function extractedView(m) {
  const keyed = (list, keyOf, norm = (x) => x) => new Map((list ?? []).filter(isExtracted).map((x) => [keyOf(x), norm(x)]));
  return {
    publishes: keyed(m.publishes, (p) => p.id, (p) => ({
      ...p,
      elements: sortedUnique(p.elements),
      sources: sortedUnique(p.sources),
      ...(p.formerly ? { formerly: sortedUnique(p.formerly) } : {}),
    })),
    dependsOn: keyed(m.dependsOn, (d) => `${d.ecosystem}:${d.package}`),
    consumes: keyed(m.consumes, (c) => c.contract),
    owners: m.owners ?? [],
    elementSchemas: Object.fromEntries(Object.entries(m.elementSchemas ?? {}).map(([k, v]) => [k, sortedUnique(v)])),
  };
}

const same = (a, b) => stableJson(a) === stableJson(b);

function diffEntry(field, id, a, b, out) {
  for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort(cmp)) {
    if (same(a[key], b[key])) continue;
    if (Array.isArray(a[key]) && Array.isArray(b[key]) && a[key].every((v) => typeof v === 'string')) {
      const added = b[key].filter((v) => !a[key].includes(v));
      const removed = a[key].filter((v) => !b[key].includes(v));
      out.push({ field, id, detail: `${key}: ${[...added.map((v) => `+${v}`), ...removed.map((v) => `-${v}`)].join(', ')}` });
    } else {
      out.push({ field, id, detail: `${key}: ${JSON.stringify(a[key])} -> ${JSON.stringify(b[key])}` });
    }
  }
}

/**
 * Compares the extracted parts of a freshly extracted manifest (extracted entries, owners,
 * elementSchemas) with the committed one. Manual entries are ignored. Each difference is
 * `{field, id?, detail}`, where `committed -> fresh` direction is: `+x` is in the fresh extraction only.
 */
export function driftBetween(fresh, committed) {
  const f = extractedView(fresh);
  const c = extractedView(committed);
  const out = [];
  for (const field of ['publishes', 'dependsOn', 'consumes']) {
    for (const id of [...new Set([...f[field].keys(), ...c[field].keys()])].sort(cmp)) {
      const inFresh = f[field].get(id);
      const inCommitted = c[field].get(id);
      if (!inCommitted) out.push({ field, id, detail: 'extracted but missing from manifest' });
      else if (!inFresh) out.push({ field, id, detail: 'in manifest but no longer extracted' });
      else diffEntry(field, id, inCommitted, inFresh, out);
    }
  }
  if (!same(f.owners, c.owners)) out.push({ field: 'owners', detail: 'CODEOWNERS entries differ from manifest owners' });
  for (const el of [...new Set([...Object.keys(f.elementSchemas), ...Object.keys(c.elementSchemas)])].sort(cmp)) {
    const a = c.elementSchemas[el];
    const b = f.elementSchemas[el];
    if (same(a, b)) continue;
    if (!a) out.push({ field: 'elementSchemas', id: el, detail: 'extracted but missing from manifest' });
    else if (!b) out.push({ field: 'elementSchemas', id: el, detail: 'in manifest but no longer extracted' });
    else diffEntry('elementSchemas', el, { schemas: a }, { schemas: b }, out);
  }
  return out;
}
