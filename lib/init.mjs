import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mapCacheDir, syncMap } from './cache.mjs';
import { CONFIG_REL, isRemoteUrl } from './config.mjs';
import { MANIFEST_REL, loadCommitted } from './drift.mjs';
import { extractRepo, kebab } from './extract/index.mjs';
import { readJson, stripBom, writeJsonStable } from './json.mjs';
import { toPosix } from './paths.mjs';
import { loadSchema, validate } from './schema.mjs';

const TEMPLATE_DIR = join(dirname(dirname(fileURLToPath(import.meta.url))), 'templates', 'map-repo');
const SYNC_TIMEOUT_MS = 5000;
const REPO_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const API_FILE = 'api.json';
const DEFAULT_PUBLIC_PATHS = ['src/**'];

export const REPO_KINDS = ['service', 'shared-lib', 'contracts', 'config', 'infra'];

export class InitUsageError extends Error {}
export class InitRefusal extends Error {}

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function mavenCoordinates(text) {
  let pom = text.replace(/<!--[\s\S]*?-->/g, '');
  const parentGroup = /<parent>[\s\S]*?<groupId>\s*([^<\s]+)\s*<\/groupId>[\s\S]*?<\/parent>/.exec(pom)?.[1];
  for (const block of ['parent', 'dependencyManagement', 'dependencies', 'build', 'profiles', 'reporting']) {
    pom = pom.replace(new RegExp(`<${block}>[\\s\\S]*?</${block}>`, 'g'), '');
  }
  const group = /<groupId>\s*([^<\s]+)\s*<\/groupId>/.exec(pom)?.[1] ?? parentGroup;
  const artifact = /<artifactId>\s*([^<\s]+)\s*<\/artifactId>/.exec(pom)?.[1];
  return group && artifact && !group.includes('${') && !artifact.includes('${') ? `${group}:${artifact}` : null;
}

function readText(path) {
  try {
    return stripBom(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/** Package names this repo publishes, from the manifests of the supported ecosystems. */
function derivePackages(repoRoot) {
  const packages = [];
  const npmName = readJson(join(repoRoot, 'package.json'), null)?.name;
  if (typeof npmName === 'string' && npmName) packages.push({ ecosystem: 'npm', name: npmName });

  const pom = readText(join(repoRoot, 'pom.xml'));
  const maven = pom && mavenCoordinates(pom);
  if (maven) packages.push({ ecosystem: 'maven', name: maven });

  const goMod = readText(join(repoRoot, 'go.mod'));
  const goModule = goMod && /^\s*module\s+"?([^\s"]+)"?/m.exec(goMod)?.[1];
  if (goModule) packages.push({ ecosystem: 'go', name: goModule });

  return packages.sort((a, b) => cmp(a.ecosystem, b.ecosystem));
}

function resolveMapUrl(repoRoot, mapUrl) {
  return isRemoteUrl(mapUrl) || isAbsolute(mapUrl) ? mapUrl : resolve(repoRoot, mapUrl);
}

// Never throws: init must still draft a manifest when the map is unreachable or empty.
function loadKnownLibraries(mapUrl) {
  const sync = syncMap(mapUrl, { timeoutMs: SYNC_TIMEOUT_MS });
  const snapshot = readJson(join(mapCacheDir(mapUrl), 'snapshot.json'), null);
  const repos = snapshot?.repos && typeof snapshot.repos === 'object' ? Object.values(snapshot.repos) : [];
  const libraries = repos
    .flatMap((m) => (Array.isArray(m?.libraries) ? m.libraries : []))
    .filter((l) => l && typeof l.id === 'string' && Array.isArray(l.packages));
  const incomplete = 'dependsOn on shared libraries may be incomplete; re-run init (or `ontology extract --write`) once the map is reachable and has a snapshot';
  if (!sync.ok) return { libraries, note: `Could not sync the map (${sync.warning}); ${snapshot ? 'used the cached snapshot, but ' : ''}${incomplete}.` };
  if (!snapshot) return { libraries, note: `The map has no snapshot yet; ${incomplete}.` };
  return { libraries, note: null };
}

function buildPrompts({ manifest, kindGiven, seeded, note }) {
  const prompts = [
    `Does this repo call other services over HTTP or consume events? The extractors cannot see that. Add each one under "consumes" in ${MANIFEST_REL} (contract id, plus "uses" naming the operations or messages you rely on).`,
  ];

  for (const c of manifest.consumes ?? []) {
    if (!Array.isArray(c.uses) || c.uses.length === 0) {
      prompts.push(`consumes ${c.contract} has no "uses": it counts as using the whole contract. List the operations or messages you use so impact narrows to real changes.`);
    }
  }

  if (!seeded && !kindGiven && manifest.repo.kind === 'service') {
    prompts.push(`Repo kind defaulted to "service". If this is a shared library, contracts, config or infra repo, re-run init with --kind ${REPO_KINDS.filter((k) => k !== 'service').join('|')}.`);
  }

  if (manifest.repo.kind === 'shared-lib') {
    if ((manifest.libraries ?? []).length === 0) {
      prompts.push(`No ${API_FILE} at the repo root. Add one ({"symbols": [{"name", "kind", "signature"}]}) and a "libraries" entry (id, packages, publicPaths) so consumers are tracked at symbol level.`);
    }
    for (const lib of manifest.libraries ?? []) {
      const found = lib.packages.map((p) => `${p.ecosystem}:${p.name}`).join(', ') || 'none found, add them';
      prompts.push(`Library "${lib.id}": confirm packages (${found}) and publicPaths (${lib.publicPaths.join(', ')}) in ${MANIFEST_REL}.`);
      const contract = (manifest.publishes ?? []).find((p) => p.kind === 'lib-api' && p.sources.includes(lib.apiFile));
      const symbols = (contract?.elements ?? []).filter((e) => e.startsWith('symbol:')).map((e) => e.slice('symbol:'.length));
      if (symbols.length) {
        prompts.push(`Duplication guard for "${lib.id}": add this entry to "duplication" in a rules/*.json file in the map repo so local copies of its symbols are flagged: ${JSON.stringify({ library: lib.id, symbols })}`);
      }
    }
  }

  if ((manifest.owners ?? []).length === 0) {
    prompts.push('No CODEOWNERS found, so no owners are recorded. Add a CODEOWNERS file (e.g. "* @org/team") and re-run extract so approvals and impact can name the owning team.');
  }
  if (note) prompts.push(note);
  return prompts;
}

function seedManifest(repoRoot, { existing, id, repoId, kind }) {
  if (existing) {
    if (repoId !== undefined && repoId !== existing.repo.id) {
      throw new InitUsageError(`--repo-id ${repoId} conflicts with repo id '${existing.repo.id}' in the existing ${MANIFEST_REL}`);
    }
    return kind ? { ...existing, repo: { ...existing.repo, kind } } : existing;
  }
  const seed = { repo: { id, kind: kind ?? 'service' } };
  if (kind === 'shared-lib' && existsSync(join(repoRoot, API_FILE))) {
    seed.libraries = [{ id, packages: derivePackages(repoRoot), publicPaths: DEFAULT_PUBLIC_PATHS, apiFile: API_FILE }];
  }
  return seed;
}

function checked(doc, schemaName, label) {
  const v = validate(doc, loadSchema(schemaName));
  if (!v.ok) throw new Error(`generated ${label} is invalid: ${v.errors.join('; ')}`);
}

// Raw file, not loadRepoConfig: a relative mapUrl must be written back as the user wrote it.
function existingConfig(repoRoot) {
  const doc = readJson(join(repoRoot, CONFIG_REL), null);
  return doc && validate(doc, loadSchema('config')).ok ? doc : null;
}

/**
 * Drafts `.ontology/manifest.json` and `.ontology/config.json` for a repo. An existing manifest seeds the
 * draft (manual entries survive), and writing over it needs `force`. Nothing is committed.
 * `knownLibraries` skips the map lookup (which otherwise syncs the map with a short timeout).
 * @returns {{manifest: object, config: object, prompts: string[], warnings: string[], existingManifest: boolean, written: string[]}}
 */
export function initRepo(repoRoot, { mapUrl, repoId, kind, staleDays, write = false, force = false, knownLibraries } = {}) {
  let url = typeof mapUrl === 'string' ? mapUrl.trim() : '';
  if (!url) {
    const existing = existingConfig(repoRoot);
    if (existing) {
      url = existing.mapUrl.trim();
      staleDays ??= existing.staleDays;
    }
  }
  if (!url) throw new InitUsageError(`init needs a map URL (--map <url>, or an existing ${CONFIG_REL}); to create a map repo first, run init-map <dir>`);
  if (kind !== undefined && !REPO_KINDS.includes(kind)) throw new InitUsageError(`--kind must be one of ${REPO_KINDS.join(', ')}`);
  if (staleDays !== undefined && !(Number.isInteger(staleDays) && staleDays >= 0)) throw new InitUsageError('--stale-days must be a non-negative integer');

  const id = repoId ?? kebab(basename(repoRoot));
  if (!REPO_ID.test(id)) {
    throw new InitUsageError(repoId === undefined
      ? `cannot derive a repo id from the directory name '${basename(repoRoot)}'; pass --repo-id <kebab-case-id>`
      : `--repo-id must be kebab-case (lowercase letters, digits, single hyphens): '${repoId}'`);
  }

  const manifestPath = join(repoRoot, MANIFEST_REL);
  const existed = existsSync(manifestPath);
  if (write && existed && !force) throw new InitRefusal(`${MANIFEST_REL} already exists; pass --force to overwrite it`);
  const committed = loadCommitted(manifestPath);
  const warnings = committed.error ? [`ignoring the existing manifest: ${committed.error}`] : [];

  let known = knownLibraries;
  let note = null;
  if (known === undefined) ({ libraries: known, note } = loadKnownLibraries(resolveMapUrl(repoRoot, url)));

  const seed = seedManifest(repoRoot, { existing: committed.manifest ?? null, id, repoId, kind });
  const extracted = extractRepo(repoRoot, seed, { knownLibraries: known });
  warnings.push(...extracted.warnings);
  const manifest = extracted.manifest;
  const config = { mapUrl: url, repoId: manifest.repo.id, ...(staleDays !== undefined && { staleDays }) };
  checked(manifest, 'manifest', MANIFEST_REL);
  checked(config, 'config', CONFIG_REL);

  const written = [];
  if (write) {
    writeJsonStable(manifestPath, manifest);
    writeJsonStable(join(repoRoot, CONFIG_REL), config);
    written.push(MANIFEST_REL, CONFIG_REL);
  }
  const prompts = buildPrompts({ manifest, kindGiven: kind !== undefined, seeded: Boolean(committed.manifest), note });
  return { manifest, config, prompts, warnings, existingManifest: existed, written };
}

function listFiles(dir, prefix = '') {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    return e.isDirectory() ? listFiles(join(dir, e.name), rel) : [rel];
  });
}

/** Copies the map-repo template into an empty or missing directory and returns the files written. Never runs git. */
export function scaffoldMap(targetDir) {
  const target = resolve(targetDir);
  if (existsSync(target)) {
    if (!statSync(target).isDirectory()) throw new InitRefusal(`${target} exists and is not a directory`);
    if (readdirSync(target).length > 0) throw new InitRefusal(`${target} is not empty; scaffold into an empty or new directory`);
  }
  mkdirSync(target, { recursive: true });
  cpSync(TEMPLATE_DIR, target, { recursive: true });
  return listFiles(target).map(toPosix).sort(cmp);
}
