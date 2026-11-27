import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { InitRefusal, InitUsageError, initRepo, scaffoldMap } from '../lib/init.mjs';
import { readJson, stableJson } from '../lib/json.mjs';
import { loadSchema, validate } from '../lib/schema.mjs';
import { makeRepo, makeSyncedRepo, runCli, tmpDir } from './helpers.mjs';

const MAP_URL = 'https://github.com/acme/system-map.git';

function bareRepo(fixture) {
  const dir = makeRepo(fixture);
  rmSync(join(dir, '.ontology'), { recursive: true, force: true });
  return dir;
}

const headOf = (repo) => spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).stdout.trim();

const draft = (repo, options = {}) => initRepo(repo, { mapUrl: MAP_URL, repoId: 'orders-svc', knownLibraries: [], ...options });

test('init drafts manifest and prompts without writing', () => {
  const repo = bareRepo('orders-svc');
  const { manifest, config, prompts, written } = draft(repo);
  assert.equal(manifest.repo.id, 'orders-svc');
  assert.equal(manifest.repo.kind, 'service');
  assert.ok(manifest.publishes.length > 0);
  assert.deepEqual(config, { mapUrl: MAP_URL, repoId: 'orders-svc' });
  assert.deepEqual(written, []);
  assert.equal(existsSync(join(repo, '.ontology')), false);
  assert.ok(prompts.some((p) => /HTTP/.test(p) && /consume/.test(p)));
  assert.ok(prompts.every((p) => typeof p === 'string'));
});

test('init defaults the repo id to the kebab-cased directory name', () => {
  const dir = join(tmpDir('so-'), 'My_Service');
  mkdirSync(join(dir, '.git'), { recursive: true });
  const { manifest, config } = initRepo(dir, { mapUrl: MAP_URL, knownLibraries: [] });
  assert.equal(manifest.repo.id, 'my-service');
  assert.equal(config.repoId, 'my-service');
});

test('init rejects an unusable repo id, kind or stale threshold', () => {
  const repo = bareRepo('orders-svc');
  assert.throws(() => draft(repo, { repoId: 'Bad_ID' }), InitUsageError);
  assert.throws(() => draft(repo, { kind: 'monolith' }), InitUsageError);
  assert.throws(() => draft(repo, { staleDays: -1 }), InitUsageError);
  assert.throws(() => draft(repo, { mapUrl: '  ' }), InitUsageError);
  const noName = tmpDir('so-');
  const odd = join(noName, '___');
  mkdirSync(join(odd, '.git'), { recursive: true });
  assert.throws(() => initRepo(odd, { mapUrl: MAP_URL, knownLibraries: [] }), /--repo-id/);
});

test('init --write creates both files valid against schemas and never commits', () => {
  const repo = bareRepo('orders-svc');
  const before = headOf(repo);
  const { written } = draft(repo, { write: true });
  assert.deepEqual(written, ['.ontology/manifest.json', '.ontology/config.json']);
  const manifest = readJson(join(repo, '.ontology', 'manifest.json'));
  const config = readJson(join(repo, '.ontology', 'config.json'));
  assert.equal(validate(manifest, loadSchema('manifest')).ok, true);
  assert.equal(validate(config, loadSchema('config')).ok, true);
  assert.equal('staleDays' in config, false);
  assert.equal(headOf(repo), before);
});

test('init --write records staleDays only when given', () => {
  const repo = bareRepo('orders-svc');
  draft(repo, { write: true, staleDays: 3 });
  assert.equal(readJson(join(repo, '.ontology', 'config.json')).staleDays, 3);
});

test('init refuses to overwrite an existing manifest unless forced, but still drafts', () => {
  const repo = makeRepo('orders-svc');
  const original = readJson(join(repo, '.ontology', 'manifest.json'));
  assert.throws(() => draft(repo, { write: true }), InitRefusal);
  assert.deepEqual(readJson(join(repo, '.ontology', 'manifest.json')), original);

  const dry = draft(repo);
  assert.equal(dry.existingManifest, true);
  assert.equal(dry.manifest.repo.id, 'orders-svc');

  draft(repo, { write: true, force: true });
  assert.equal(validate(readJson(join(repo, '.ontology', 'manifest.json')), loadSchema('manifest')).ok, true);
});

test('init prompts for consumes entries that declare no uses', () => {
  const repo = makeRepo('orders-svc');
  const manifestPath = join(repo, '.ontology', 'manifest.json');
  const manifest = readJson(manifestPath);
  manifest.consumes = [
    { contract: 'billing-svc/billing-api', source: 'manual' },
    { contract: 'notify-svc/notify-events', uses: ['event:Sent'], source: 'manual' },
  ];
  writeFileSync(manifestPath, stableJson(manifest));
  const { prompts } = draft(repo);
  const noUses = prompts.filter((p) => p.includes('has no "uses"'));
  assert.equal(noUses.length, 1);
  assert.match(noUses[0], /billing-svc\/billing-api/);
});

test('init suggests adding CODEOWNERS when there is none', () => {
  const repo = bareRepo('orders-svc');
  rmSync(join(repo, 'CODEOWNERS'), { force: true });
  assert.ok(draft(repo).prompts.some((p) => /CODEOWNERS/.test(p)));
  const withOwners = bareRepo('orders-svc');
  assert.ok(!draft(withOwners).prompts.some((p) => /No CODEOWNERS/.test(p)));
});

test('shared lib init suggests duplication symbols from api.json', () => {
  const repo = bareRepo('shared-money');
  writeFileSync(join(repo, 'package.json'), '{"name": "@acme/money"}\n');
  const { manifest, prompts } = initRepo(repo, { mapUrl: MAP_URL, repoId: 'shared-money', kind: 'shared-lib', knownLibraries: [] });
  assert.equal(manifest.repo.kind, 'shared-lib');
  assert.deepEqual(manifest.libraries, [
    { id: 'shared-money', packages: [{ ecosystem: 'npm', name: '@acme/money' }], publicPaths: ['src/**'], apiFile: 'api.json' },
  ]);
  assert.deepEqual(manifest.publishes.map((p) => [p.id, p.kind]), [['shared-money/shared-money-api', 'lib-api']]);
  const dup = prompts.find((p) => p.startsWith('Duplication guard'));
  assert.ok(dup, 'duplication prompt present');
  assert.match(dup, /formatMoney/);
  assert.match(dup, /parseMoney/);
  assert.ok(prompts.some((p) => p.startsWith('Library "shared-money"') && p.includes('npm:@acme/money') && p.includes('src/**')));
});

test('shared lib init derives maven and go package names', () => {
  const repo = bareRepo('shared-money');
  writeFileSync(join(repo, 'pom.xml'), '<project><parent><groupId>org.parent</groupId></parent><artifactId>money</artifactId><dependencies><dependency><groupId>x</groupId><artifactId>y</artifactId></dependency></dependencies></project>');
  writeFileSync(join(repo, 'go.mod'), 'module github.com/acme/money\n\ngo 1.22\n');
  const { manifest } = initRepo(repo, { mapUrl: MAP_URL, repoId: 'shared-money', kind: 'shared-lib', knownLibraries: [] });
  assert.deepEqual(manifest.libraries[0].packages, [
    { ecosystem: 'go', name: 'github.com/acme/money' },
    { ecosystem: 'maven', name: 'org.parent:money' },
  ]);
});

test('shared lib without api.json prompts to declare libraries', () => {
  const repo = bareRepo('orders-svc');
  const { manifest, prompts } = draft(repo, { kind: 'shared-lib' });
  assert.equal(manifest.libraries, undefined);
  assert.ok(prompts.some((p) => /No api\.json/.test(p)));
});

test('init resolves known libraries from the synced map and notes an unreachable one', () => {
  const { mapDir } = makeSyncedRepo('orders-svc');
  const repo = bareRepo('orders-svc');
  writeFileSync(join(repo, 'package.json'), '{"name": "svc", "dependencies": {"@acme/money": "^1.0.0"}}\n');

  const synced = initRepo(repo, { mapUrl: mapDir, repoId: 'orders-svc' });
  assert.ok(synced.manifest.dependsOn.some((d) => d.library === 'shared-money' && d.package === '@acme/money'));
  assert.ok(!synced.prompts.some((p) => /may be incomplete/.test(p)));

  const missing = join(tmpDir('so-gone-'), 'no-such-map');
  const offline = initRepo(repo, { mapUrl: missing, repoId: 'orders-svc' });
  assert.deepEqual(offline.manifest.dependsOn, []);
  assert.ok(offline.prompts.some((p) => /may be incomplete/.test(p)));
});

test('scaffoldMap refuses non-empty dir', () => {
  const dir = tmpDir('so-scaffold-');
  writeFileSync(join(dir, 'keep.txt'), 'x');
  assert.throws(() => scaffoldMap(dir), InitRefusal);
  assert.equal(existsSync(join(dir, 'repos.json')), false);
});

test('scaffoldMap copies the template, dotfiles included, into new and empty dirs', () => {
  const fresh = join(tmpDir('so-scaffold-'), 'nested', 'map');
  const written = scaffoldMap(fresh);
  assert.deepEqual(written, [...written].sort());
  for (const rel of ['repos.json', 'teams.json', 'glossary.json', 'README.md', 'rules/default.json', '.github/workflows/aggregate.yml', '.gitlab-ci.yml']) {
    assert.ok(written.includes(rel), `${rel} written`);
    assert.ok(existsSync(join(fresh, rel)), `${rel} exists`);
  }
  assert.equal(existsSync(join(fresh, '.git')), false);
  assert.ok(written.every((p) => !p.includes('\\')));

  const empty = tmpDir('so-scaffold-');
  assert.deepEqual(scaffoldMap(empty), written);
});

test('init CLI: exit 2 without --map, 1 on refusal, 0 on a draft and on --write', () => {
  const repo = bareRepo('orders-svc');
  const base = ['init', '--repo-id', 'orders-svc'];
  assert.equal(runCli(base, { cwd: repo }).code, 2);
  assert.equal(runCli([...base, '--map', MAP_URL, '--kind', 'nope'], { cwd: repo }).code, 2);
  assert.equal(runCli([...base, '--map', MAP_URL, '--stale-days', 'x'], { cwd: repo }).code, 2);

  const missing = join(tmpDir('so-gone-'), 'no-such-map');
  const dry = runCli([...base, '--map', missing, '--json'], { cwd: repo });
  assert.equal(dry.code, 0, dry.stderr);
  const out = JSON.parse(dry.stdout);
  assert.equal(out.manifest.repo.id, 'orders-svc');
  assert.deepEqual(out.written, []);
  assert.equal(existsSync(join(repo, '.ontology')), false);

  const wrote = runCli([...base, '--map', missing, '--write', '--stale-days', '2'], { cwd: repo });
  assert.equal(wrote.code, 0, wrote.stderr);
  assert.match(wrote.stdout, /wrote \.ontology\/manifest\.json/);
  assert.equal(readJson(join(repo, '.ontology', 'config.json')).staleDays, 2);

  const again = runCli([...base, '--map', missing, '--write'], { cwd: repo });
  assert.equal(again.code, 1);
  assert.match(again.stderr, /--force/);
  assert.equal(runCli([...base, '--map', missing, '--write', '--force'], { cwd: repo }).code, 0);
});

test('init without --map falls back to the existing config, and still exits 2 when there is none', () => {
  const repo = bareRepo('orders-svc');
  const base = ['init', '--repo-id', 'orders-svc'];
  const missing = join(tmpDir('so-gone-'), 'no-such-map');
  assert.equal(runCli([...base, '--map', missing, '--write', '--stale-days', '3'], { cwd: repo }).code, 0);

  const dry = runCli([...base, '--json'], { cwd: repo });
  assert.equal(dry.code, 0, dry.stderr);
  assert.deepEqual(JSON.parse(dry.stdout).config, { mapUrl: missing, repoId: 'orders-svc', staleDays: 3 });

  const flagWins = JSON.parse(runCli([...base, '--stale-days', '9', '--json'], { cwd: repo }).stdout);
  assert.equal(flagWins.config.staleDays, 9);

  assert.equal(runCli([...base, '--write', '--force'], { cwd: repo }).code, 0);
  assert.deepEqual(readJson(join(repo, '.ontology', 'config.json')), { mapUrl: missing, repoId: 'orders-svc', staleDays: 3 });

  writeFileSync(join(repo, '.ontology', 'config.json'), '{"repoId":"orders-svc"}');
  const invalid = runCli([...base, '--json'], { cwd: repo });
  assert.equal(invalid.code, 2);
  assert.match(invalid.stderr, /needs a map URL/);
});

test('init-map CLI scaffolds a directory and refuses a non-empty one', () => {
  const dir = join(tmpDir('so-scaffold-'), 'map');
  const ok = runCli(['init-map', dir]);
  assert.equal(ok.code, 0, ok.stderr);
  assert.match(ok.stdout, /^repos\.json$/m);
  assert.match(ok.stdout, /^\.github\/workflows\/aggregate\.yml$/m);
  assert.match(ok.stdout, /ONTOLOGY_READ_TOKEN/);

  const again = runCli(['init-map', dir]);
  assert.equal(again.code, 1);
  assert.match(again.stderr, /not empty/);
  assert.equal(runCli(['init-map']).code, 2);
});
