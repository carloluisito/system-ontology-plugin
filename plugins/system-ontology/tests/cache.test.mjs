import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { loadContext, mapCacheDir, syncMap } from '../lib/cache.mjs';
import { loadRepoConfig } from '../lib/config.mjs';
import { run } from '../lib/cli.mjs';
import { readJson, stableJson } from '../lib/json.mjs';
import { buildFixtureSnapshot, makeRepo, pluginRoot, runCli, tmpDir } from './helpers.mjs';

const NOW = Date.parse('2026-11-28T00:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const iso = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString();

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

function commitSnapshot(mapRepo, snapshot, message = 'snapshot') {
  writeFileSync(join(mapRepo, 'snapshot.json'), stableJson(snapshot));
  git(mapRepo, ['add', '-A']);
  git(mapRepo, ['commit', '-q', '-m', message]);
  return git(mapRepo, ['rev-parse', 'HEAD']);
}

function mapRepo(options = {}) {
  const dir = makeRepo('system-map');
  commitSnapshot(dir, buildFixtureSnapshot({ generatedAt: iso(1), ...options }));
  return dir;
}

function setup(options = {}) {
  const map = mapRepo(options.snapshot);
  const data = tmpDir('so-data-');
  const dataDirFn = () => data;
  return { map, data, dataDirFn };
}

function workRepo(mapUrl, { fixture = 'billing-svc', config } = {}) {
  const dir = makeRepo(fixture);
  mkdirSync(join(dir, '.ontology'), { recursive: true });
  writeFileSync(join(dir, '.ontology', 'config.json'), JSON.stringify(config ?? { mapUrl, repoId: fixture }));
  return dir;
}

test('mapCacheDir is a stable 16-char hash under the data dir', () => {
  const a = mapCacheDir('https://example.com/map.git', { dataDirFn: () => '/d' });
  assert.equal(a, mapCacheDir('https://example.com/map.git', { dataDirFn: () => '/d' }));
  assert.notEqual(a, mapCacheDir('https://example.com/other.git', { dataDirFn: () => '/d' }));
  assert.match(a.replace(/\\/g, '/'), /^\/d\/maps\/[0-9a-f]{16}$/);
});

test('loadRepoConfig defaults staleDays, returns null when absent, throws when invalid', () => {
  const url = 'https://example.com/m.git';
  const dir = workRepo(url, { config: { mapUrl: url, repoId: 'r' } });
  assert.deepEqual(loadRepoConfig(dir), { mapUrl: url, repoId: 'r', staleDays: 7 });
  writeFileSync(join(dir, '.ontology', 'config.json'), JSON.stringify({ mapUrl: url, repoId: 'r', staleDays: 3 }));
  assert.equal(loadRepoConfig(dir).staleDays, 3);
  writeFileSync(join(dir, '.ontology', 'config.json'), JSON.stringify({ mapUrl: 'u' }));
  assert.throws(() => loadRepoConfig(dir), /config\.json is invalid.*repoId/);
  rmSync(join(dir, '.ontology', 'config.json'));
  assert.equal(loadRepoConfig(dir), null);
});

test('syncMap clones local map repo', () => {
  const { map, dataDirFn } = setup();
  const r = syncMap(map, { dataDirFn });
  assert.equal(r.ok, true, r.warning);
  assert.equal(r.dir, mapCacheDir(map, { dataDirFn }));
  assert.equal(r.commit, git(map, ['rev-parse', 'HEAD']));
  assert.ok(existsSync(join(r.dir, 'snapshot.json')));
});

test('syncMap fetches new commits into an existing cache', () => {
  const { map, dataDirFn } = setup();
  assert.equal(syncMap(map, { dataDirFn }).ok, true);
  const next = commitSnapshot(map, buildFixtureSnapshot({ generatedAt: iso(0) }), 'refresh');
  const r = syncMap(map, { dataDirFn });
  assert.equal(r.ok, true, r.warning);
  assert.equal(r.commit, next);
  assert.equal(readJson(join(r.dir, 'snapshot.json')).generatedAt, iso(0));
});

test('syncMap re-clones when the cache origin does not match mapUrl', () => {
  const { map, dataDirFn } = setup();
  const first = syncMap(map, { dataDirFn });
  git(first.dir, ['remote', 'set-url', 'origin', 'https://example.invalid/other.git']);
  writeFileSync(join(first.dir, 'stray.txt'), 'x');
  const r = syncMap(map, { dataDirFn });
  assert.equal(r.ok, true, r.warning);
  assert.equal(existsSync(join(r.dir, 'stray.txt')), false);
  assert.match(git(r.dir, ['config', '--get', 'remote.origin.url']).replace(/\\/g, '/'), /so-repo-/);
});

test('failed first clone leaves no cache directory behind', () => {
  const data = tmpDir('so-data-');
  const dataDirFn = () => data;
  const missing = join(tmpDir('so-gone-'), 'nope');
  const r = syncMap(missing, { dataDirFn, timeoutMs: 2000 });
  assert.equal(r.ok, false);
  assert.match(r.warning, /could not clone map/);
  assert.equal(existsSync(r.dir), false);
  assert.deepEqual(readdirSync(join(data, 'maps')), []);
});

test('unreachable url returns ok:false within timeout and keeps cache', () => {
  const { map, dataDirFn } = setup();
  assert.equal(syncMap(map, { dataDirFn }).ok, true);
  const dir = mapCacheDir(map, { dataDirFn });
  rmSync(map, { recursive: true, force: true });
  const started = Date.now();
  const r = syncMap(map, { dataDirFn, timeoutMs: 2000 });
  assert.equal(r.ok, false);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started}ms`);
  assert.match(r.warning, /could not fetch map/);
  assert.ok(existsSync(join(dir, 'snapshot.json')));
  assert.ok(r.commit);
});

test('loadContext returns null outside a repo and without config', () => {
  assert.equal(loadContext(tmpDir('so-nogit-')), null);
  const bare = makeRepo('none');
  assert.equal(loadContext(bare), null);
});

test('loadContext reports snapshot, commit and age', () => {
  const { map, dataDirFn } = setup();
  const work = workRepo(map);
  assert.equal(loadContext(work, { dataDirFn }).snapshot, null);
  syncMap(map, { dataDirFn });
  const ctx = loadContext(work, { dataDirFn, now: () => NOW });
  assert.equal(ctx.repoId, 'billing-svc');
  assert.equal(ctx.mapCommit, git(map, ['rev-parse', 'HEAD']));
  assert.equal(ctx.ageDays, 1);
  assert.equal(ctx.stale, false);
  assert.deepEqual(ctx.warnings, []);
  assert.ok(ctx.index.contract('orders-svc/order-events'));
});

test('missing snapshot gives snapshot:null with a warning', () => {
  const { map, dataDirFn } = setup();
  const work = workRepo(map);
  const ctx = loadContext(work, { dataDirFn });
  assert.equal(ctx.snapshot, null);
  assert.equal(ctx.index, null);
  assert.equal(ctx.stale, false);
  assert.match(ctx.warnings[0], /no map snapshot/);
});

test('malformed snapshot.json gives snapshot:null with a warning and does not throw', () => {
  const { map, dataDirFn } = setup();
  const work = workRepo(map);
  const { dir } = syncMap(map, { dataDirFn });
  writeFileSync(join(dir, 'snapshot.json'), '{ not json');
  const ctx = loadContext(work, { dataDirFn });
  assert.equal(ctx.snapshot, null);
  assert.match(ctx.warnings[0], /malformed/);
});

test('invalid config yields a context with the config error as a warning', () => {
  const work = workRepo('u', { config: { mapUrl: 'u' } });
  const ctx = loadContext(work);
  assert.equal(ctx.config, null);
  assert.equal(ctx.snapshot, null);
  assert.match(ctx.warnings[0], /config\.json is invalid/);
});

test('stale flagged after staleDays', () => {
  const { map, dataDirFn } = setup({ snapshot: { generatedAt: iso(8) } });
  const work = workRepo(map);
  syncMap(map, { dataDirFn });
  const ctx = loadContext(work, { dataDirFn, now: () => NOW });
  assert.equal(ctx.ageDays, 8);
  assert.equal(ctx.stale, true);

  writeFileSync(join(work, '.ontology', 'config.json'), JSON.stringify({ mapUrl: map, repoId: 'billing-svc', staleDays: 10 }));
  assert.equal(loadContext(work, { dataDirFn, now: () => NOW }).stale, false);
});

test('ageDays floors partial days and is stale only above the threshold', () => {
  const { map, dataDirFn } = setup({ snapshot: { generatedAt: new Date(NOW - 7.9 * DAY).toISOString() } });
  const work = workRepo(map);
  syncMap(map, { dataDirFn });
  const ctx = loadContext(work, { dataDirFn, now: () => NOW });
  assert.equal(ctx.ageDays, 7);
  assert.equal(ctx.stale, false);
});

test('local manifest overrides snapshot entry and consumer index is rebuilt', () => {
  const { map, dataDirFn } = setup();
  const work = workRepo(map);
  syncMap(map, { dataDirFn });
  const before = loadContext(work, { dataDirFn, now: () => NOW });
  assert.equal(before.snapshot.consumerIndex['orders-svc/order-events'].some((e) => e.repo === 'billing-svc'), true);

  const manifestPath = join(work, '.ontology', 'manifest.json');
  const manifest = readJson(manifestPath);
  manifest.consumes = manifest.consumes.filter((c) => c.contract !== 'orders-svc/order-events');
  writeFileSync(manifestPath, stableJson(manifest));

  const after = loadContext(work, { dataDirFn, now: () => NOW });
  assert.deepEqual(after.warnings, []);
  assert.deepEqual(after.snapshot.repos['billing-svc'].consumes, manifest.consumes);
  assert.equal(after.snapshot.consumerIndex['orders-svc/order-events'].some((e) => e.repo === 'billing-svc'), false);
  assert.ok(after.index);
});

test('invalid local manifest is ignored with a warning', () => {
  const { map, dataDirFn } = setup();
  const work = workRepo(map);
  syncMap(map, { dataDirFn });
  const before = loadContext(work, { dataDirFn, now: () => NOW });
  writeFileSync(join(work, '.ontology', 'manifest.json'), JSON.stringify({ publishes: 'nope' }));
  const ctx = loadContext(work, { dataDirFn, now: () => NOW });
  assert.deepEqual(ctx.snapshot.repos['billing-svc'], before.snapshot.repos['billing-svc']);
  assert.match(ctx.warnings.join('\n'), /manifest\.json is invalid/);
});

function cli(args, { cwd, data, input }) {
  return runCli(args, { cwd, env: { CLAUDE_PLUGIN_DATA: data }, input });
}

test('sync --hook outside repo prints nothing, exit 0', () => {
  const r = cli(['sync', '--hook'], { cwd: tmpDir('so-nogit-'), data: tmpDir('so-data-'), input: JSON.stringify({ cwd: tmpDir('so-nogit-') }) });
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
});

test('sync --hook prints nothing when fresh, using cwd from stdin', () => {
  const { map, data } = setup();
  const work = workRepo(map);
  const r = cli(['sync', '--hook'], { cwd: tmpDir('so-elsewhere-'), data, input: JSON.stringify({ cwd: work, session_id: 's', hook_event_name: 'SessionStart' }) });
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
  assert.ok(existsSync(join(mapCacheDir(map, { dataDirFn: () => data }), 'snapshot.json')));
});

test('sync --hook warns when the snapshot is stale', () => {
  const { map, data } = setup({ snapshot: { generatedAt: new Date(Date.now() - 9 * DAY).toISOString() } });
  const work = workRepo(map);
  const r = cli(['sync', '--hook'], { cwd: work, data, input: JSON.stringify({ cwd: work }) });
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim().split('\n').length, 1);
  const out = JSON.parse(r.stdout);
  assert.match(out.systemMessage, /9 days old/);
});

test('sync --hook names the count of repos that failed to aggregate', () => {
  const { map, data } = setup({
    snapshot: { fetchErrors: [{ repo: 'notify-svc', error: 'HTTP 502' }, { repo: 'billing-svc', error: 'HTTP 404' }] },
  });
  const work = workRepo(map);
  const r = cli(['sync', '--hook'], { cwd: work, data, input: JSON.stringify({ cwd: work }) });
  assert.equal(r.code, 0);
  assert.match(JSON.parse(r.stdout).systemMessage, /2 repos failed/);
});

test('sync --hook reports an unreachable map with no cache, exit 0', () => {
  const data = tmpDir('so-data-');
  const work = workRepo(join(tmpDir('so-gone-'), 'missing'));
  const r = cli(['sync', '--hook'], { cwd: work, data, input: JSON.stringify({ cwd: work }) });
  assert.equal(r.code, 0);
  assert.match(JSON.parse(r.stdout).systemMessage, /unreachable.*no cached snapshot/s);
});

test('sync --hook reports an unreachable map and keeps using the cache', () => {
  const { map, data } = setup();
  const work = workRepo(map);
  assert.equal(cli(['sync', '--hook'], { cwd: work, data, input: JSON.stringify({ cwd: work }) }).stdout, '');
  rmSync(map, { recursive: true, force: true });
  const r = cli(['sync', '--hook'], { cwd: work, data, input: JSON.stringify({ cwd: work }) });
  assert.equal(r.code, 0);
  assert.match(JSON.parse(r.stdout).systemMessage, /unreachable.*cached snapshot/s);
});

test('sync --hook never fails on bad stdin or flags', () => {
  const quiet = { cwd: tmpDir('so-nogit-'), data: tmpDir('so-data-') };
  for (const input of ['', 'not json']) {
    const r = cli(['sync', '--hook'], { ...quiet, input });
    assert.equal(r.code, 0, input);
    assert.match(JSON.parse(r.stdout).systemMessage, /^system-ontology sync error: /);
  }
  const noCwd = cli(['sync', '--hook'], { ...quiet, input: '[]' });
  assert.equal(noCwd.code, 0);
  assert.equal(noCwd.stdout, '');
  const extra = cli(['sync', '--hook', '--bogus'], { ...quiet, input: '{}' });
  assert.equal(extra.code, 0);
}
);

test('sync --hook reports an invalid repo config', () => {
  const work = workRepo('u', { config: { mapUrl: 'u' } });
  const r = cli(['sync', '--hook'], { cwd: work, data: tmpDir('so-data-'), input: JSON.stringify({ cwd: work }) });
  assert.equal(r.code, 0);
  assert.match(JSON.parse(r.stdout).systemMessage, /config\.json is invalid/);
});

test('sync prints commit, age and stale flag; --json is machine readable', () => {
  const { map, data } = setup();
  const work = workRepo(map);
  const human = cli(['sync'], { cwd: work, data });
  assert.equal(human.code, 0, human.stderr);
  assert.match(human.stdout, /commit: [0-9a-f]{7,}/);
  assert.match(human.stdout, /age: \d+ days?/);
  assert.match(human.stdout, /stale: no/);

  const json = JSON.parse(cli(['sync', '--json'], { cwd: work, data }).stdout);
  assert.equal(json.synced, true);
  assert.equal(json.stale, false);
  assert.equal(json.commit, git(map, ['rev-parse', 'HEAD']));
  assert.equal(json.repoId, 'billing-svc');
});

test('sync exits 1 when unreachable and no cache exists, 0 when a cache exists', () => {
  const data = tmpDir('so-data-');
  const work = workRepo(join(tmpDir('so-gone-'), 'missing'));
  const r = cli(['sync'], { cwd: work, data });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /could not clone map/);

  const { map } = setup();
  const good = workRepo(map);
  assert.equal(cli(['sync'], { cwd: good, data }).code, 0);
  rmSync(map, { recursive: true, force: true });
  const again = cli(['sync'], { cwd: good, data });
  assert.equal(again.code, 0);
  assert.match(again.stderr, /could not fetch map/);
});

test('sync without config exits 2; run() accepts injected stdin for --hook', async () => {
  const r = cli(['sync'], { cwd: makeRepo('none'), data: tmpDir('so-data-') });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /config/);

  let out = '';
  const code = await run(['sync', '--hook'], { stdin: '{"cwd":"' + tmpDir('so-nogit-').replace(/\\/g, '/') + '"}', stdout: { write: (s) => (out += s) }, stderr: { write() {} } });
  assert.equal(code, 0);
  assert.equal(out, '');
});

test('a leftover index.lock in the cache is healed by recloning', () => {
  const { map, dataDirFn } = setup();
  const first = syncMap(map, { dataDirFn });
  writeFileSync(join(first.dir, '.git', 'index.lock'), '');
  const next = commitSnapshot(map, buildFixtureSnapshot({ generatedAt: iso(0) }), 'refresh');
  const r = syncMap(map, { dataDirFn });
  assert.equal(r.ok, true, r.warning);
  assert.equal(r.commit, next);
  assert.equal(existsSync(join(r.dir, '.git', 'index.lock')), false);
});

test('a live sync lock makes syncMap skip quietly; a stale one is broken', () => {
  const { map, dataDirFn } = setup();
  const first = syncMap(map, { dataDirFn });
  const lock = `${first.dir}.lock`;
  mkdirSync(lock);
  const skipped = syncMap(map, { dataDirFn });
  assert.equal(skipped.ok, true);
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.warning, undefined);
  assert.equal(skipped.commit, first.commit);

  const old = new Date(Date.now() - 120000);
  utimesSync(lock, old, old);
  const r = syncMap(map, { dataDirFn });
  assert.equal(r.ok, true);
  assert.equal(r.skipped, undefined);
  assert.equal(existsSync(lock), false);
});

function runAsync(args, { cwd, data, input }) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [join(pluginRoot, 'bin', 'ontology.mjs'), ...args], { cwd, env: { ...process.env, CLAUDE_PLUGIN_DATA: data } });
    let stdout = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.on('close', (code) => resolveRun({ code, stdout }));
    child.stdin.end(input);
  });
}

test('concurrent syncs never report the map as unreachable', async () => {
  for (const warm of [true, false]) {
    const { map, data } = setup();
    const work = workRepo(map);
    const input = JSON.stringify({ cwd: work });
    if (warm) assert.equal(cli(['sync', '--hook'], { cwd: work, data, input }).code, 0);
    const results = await Promise.all([1, 2, 3].map(() => runAsync(['sync', '--hook'], { cwd: work, data, input })));
    for (const r of results) {
      assert.equal(r.code, 0);
      assert.doesNotMatch(r.stdout, /unreachable|sync failed|sync error/, `warm=${warm}: ${r.stdout}`);
      if (warm) assert.equal(r.stdout, '');
    }
  }
});

test('transports that run commands are rejected quickly', () => {
  const { dataDirFn } = setup();
  for (const url of ['ext::sh -c "echo pwned"', 'fd::17/foo']) {
    const started = Date.now();
    const r = syncMap(url, { dataDirFn, timeoutMs: 5000 });
    assert.equal(r.ok, false, url);
    assert.match(r.warning, /not allowed/, url);
    assert.ok(Date.now() - started < 2500, `${url} took ${Date.now() - started}ms`);
  }
});

test('a hanging remote is cut off at the deadline', () => {
  const { dataDirFn } = setup();
  const started = Date.now();
  const r = syncMap('http://10.255.255.1/x.git', { dataDirFn, timeoutMs: 2000 });
  assert.equal(r.ok, false);
  assert.ok(Date.now() - started < 3500, `took ${Date.now() - started}ms`);
});

test('failure warning names the first git error line, not the trailing hint', () => {
  const { map, dataDirFn } = setup();
  assert.equal(syncMap(map, { dataDirFn }).ok, true);
  rmSync(map, { recursive: true, force: true });
  const r = syncMap(map, { dataDirFn, timeoutMs: 2000 });
  assert.match(r.warning, /^could not fetch map: fatal: .*(does not appear to be a git repository|does not exist)/);
  assert.equal(r.unreachable, true);
});

test('sync --hook says "sync failed" rather than "unreachable" for non-network failures', () => {
  const work = workRepo('ext::sh -c true');
  const r = cli(['sync', '--hook'], { cwd: work, data: tmpDir('so-data-'), input: JSON.stringify({ cwd: work }) });
  assert.equal(r.code, 0);
  assert.match(JSON.parse(r.stdout).systemMessage, /map sync failed.*not allowed/);
});

test('syncMap sweeps leftover tmp and old directories', () => {
  const { map, dataDirFn } = setup();
  const dir = mapCacheDir(map, { dataDirFn });
  mkdirSync(dirname(dir), { recursive: true });
  for (const suffix of ['.tmp-1', '.old-2']) mkdirSync(`${dir}${suffix}`);
  const unrelated = join(dirname(dir), 'keep-me');
  mkdirSync(unrelated);
  assert.equal(syncMap(map, { dataDirFn }).ok, true);
  assert.equal(existsSync(`${dir}.tmp-1`), false);
  assert.equal(existsSync(`${dir}.old-2`), false);
  assert.equal(existsSync(unrelated), true);
});

test('map commit is read from packed refs too', () => {
  const { map, dataDirFn } = setup();
  const work = workRepo(map);
  const { dir, commit } = syncMap(map, { dataDirFn });
  git(dir, ['pack-refs', '--all']);
  assert.equal(loadContext(work, { dataDirFn, now: () => NOW }).mapCommit, commit);
});

test('relative local mapUrl resolves against the repo root, remote urls are untouched', () => {
  const { map } = setup();
  const work = workRepo(map);
  const write = (mapUrl) => writeFileSync(join(work, '.ontology', 'config.json'), JSON.stringify({ mapUrl, repoId: 'r' }));
  write(relative(work, map));
  assert.equal(loadRepoConfig(work).mapUrl, resolve(map));
  for (const url of ['https://example.com/m.git', 'git@example.com:org/m.git', 'ssh://git@example.com/m.git']) {
    write(url);
    assert.equal(loadRepoConfig(work).mapUrl, url);
  }
  write('   ');
  assert.throws(() => loadRepoConfig(work), /mapUrl must not be empty/);
});

test('a local manifest for another repo id or with a foreign contract id is ignored with a warning', () => {
  const { map, dataDirFn } = setup();
  const work = workRepo(map);
  syncMap(map, { dataDirFn });
  const manifestPath = join(work, '.ontology', 'manifest.json');
  const original = readJson(manifestPath);
  const snapshotEntry = loadContext(work, { dataDirFn, now: () => NOW }).snapshot.repos['billing-svc'];

  writeFileSync(manifestPath, stableJson({ ...original, repo: { ...original.repo, id: 'orders-svc' }, consumes: [] }));
  const renamed = loadContext(work, { dataDirFn, now: () => NOW });
  assert.deepEqual(renamed.snapshot.repos['billing-svc'], snapshotEntry);
  assert.match(renamed.warnings.join('\n'), /manifest repo\.id 'orders-svc' does not match 'billing-svc'; using the snapshot entry for billing-svc/);

  const publishes = [...original.publishes, { id: 'orders-svc/orders-api', kind: 'http', sources: ['copy.yaml'], elements: [], policy: 'free', source: 'manual' }];
  writeFileSync(manifestPath, stableJson({ ...original, publishes }));
  const foreign = loadContext(work, { dataDirFn, now: () => NOW });
  assert.deepEqual(foreign.snapshot.repos['billing-svc'], snapshotEntry);
  assert.equal(foreign.index.policyFor('orders-svc/orders-api'), 'breaking-needs-consumer-ack');
  assert.match(foreign.warnings.join('\n'), /publishes 'orders-svc\/orders-api' outside 'billing-svc\/'/);
});
