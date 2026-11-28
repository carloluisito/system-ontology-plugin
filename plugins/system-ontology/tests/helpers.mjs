import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncMap } from '../lib/cache.mjs';
import { buildConsumerIndex } from '../lib/graph.mjs';
import { readJson, stableJson } from '../lib/json.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const pluginRoot = dirname(here);
const bin = join(pluginRoot, 'bin', 'ontology.mjs');

export function tmpDir(prefix = 'so-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout;
}

export function makeRepo(fixture) {
  const dir = tmpDir('so-repo-');
  const src = join(here, 'fixtures', 'org', fixture);
  if (existsSync(src)) cpSync(src, dir, { recursive: true });
  else mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '--allow-empty', '-m', 'init']);
  return dir;
}

export function runCli(args, { cwd, env, input } = {}) {
  const r = spawnSync(process.execPath, [bin, ...args], {
    cwd,
    env: { ...process.env, ...env },
    input,
    encoding: 'utf8',
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

const fixtureOrg = join(here, 'fixtures', 'org');
const FIXTURE_REPOS = ['orders-svc', 'billing-svc', 'notify-svc', 'shared-money'];
const fixtureMap = join(fixtureOrg, "system-map");

export function fixtureManifests() {
  const out = {};
  for (const id of FIXTURE_REPOS) out[id] = readJson(join(fixtureOrg, id, '.ontology', 'manifest.json'));
  return out;
}

// options.manifests: a function mutating the freshly read manifests map, or an object merged by repo id (null removes).
export function buildFixtureSnapshot(options = {}) {
  let manifests = fixtureManifests();
  if (typeof options.manifests === 'function') options.manifests(manifests);
  else if (options.manifests) {
    for (const [id, m] of Object.entries(options.manifests)) {
      if (m === null) delete manifests[id];
      else manifests[id] = m;
    }
  }
  manifests = Object.fromEntries(Object.entries(manifests).sort(([a], [b]) => (a < b ? -1 : 1)));
  return {
    schemaVersion: 1,
    generatedAt: options.generatedAt ?? '2026-11-27T00:00:00.000Z',
    repos: manifests,
    consumerIndex: buildConsumerIndex(manifests),
    teams: options.teams ?? readJson(join(fixtureMap, "teams.json")),
    glossary: options.glossary ?? readJson(join(fixtureMap, "glossary.json")),
    rules: options.rules ?? readJson(join(fixtureMap, "rules", "default.json")),
    fetchErrors: options.fetchErrors ?? [],
    repoHosts: options.repoHosts ?? Object.fromEntries(readJson(join(fixtureMap, 'repos.json')).map(({ id, host, url }) => [id, { host, url }])),
  };
}

// Warms the plugin data cache from a local map repo; creates a throwaway data dir when the runner did not set one.
export function makeSyncedRepo(fixture, { snapshot } = {}) {
  if (!process.env.CLAUDE_PLUGIN_DATA) process.env.CLAUDE_PLUGIN_DATA = tmpDir('so-data-');
  const mapDir = makeRepo('system-map');
  writeFileSync(join(mapDir, 'snapshot.json'), stableJson(snapshot ?? buildFixtureSnapshot({ generatedAt: new Date().toISOString() })));
  git(mapDir, ['add', '-A']);
  git(mapDir, ['commit', '-q', '-m', 'snapshot']);

  const repoRoot = makeRepo(fixture);
  const configPath = join(repoRoot, '.ontology', 'config.json');
  writeFileSync(configPath, stableJson({ ...readJson(configPath), mapUrl: mapDir }));
  git(repoRoot, ['add', '-A']);
  git(repoRoot, ['commit', '-q', '-m', 'point at local map']);

  const sync = syncMap(mapDir);
  if (!sync.ok) throw new Error(`syncMap failed: ${sync.warning}`);
  return { repoRoot, mapDir };
}
