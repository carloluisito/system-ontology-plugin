import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { aggregate } from '../lib/aggregate.mjs';
import { run } from '../lib/cli.mjs';
import { readJson, stableJson } from '../lib/json.mjs';
import { loadSchema, validate } from '../lib/schema.mjs';
import { buildFixtureSnapshot, fixtureManifests, makeRepo, pluginRoot, runCli, tmpDir } from './helpers.mjs';

const fixtureMap = join(pluginRoot, 'tests', 'fixtures', 'org', 'system-map');
const templates = join(pluginRoot, 'templates', 'map-repo');
const NOW = new Date('2026-11-28T10:00:00.000Z');
const now = () => NOW;
const at = (hour) => new Date(`2026-11-28T${hour}:00:00.000Z`);

function mapDir() {
  const dir = tmpDir('so-map-');
  cpSync(fixtureMap, dir, { recursive: true });
  return dir;
}

const fail = (error) => ({ ok: false, error });

function fakeManifests(overrides = {}) {
  const manifests = fixtureManifests();
  return async (entry) => {
    const o = overrides[entry.id];
    if (o) return typeof o === 'function' ? o(entry) : o;
    return { ok: true, manifest: manifests[entry.id] };
  };
}

function saveSnapshot(dir, snapshot) {
  writeFileSync(join(dir, 'snapshot.json'), stableJson(snapshot));
}

test('aggregates fixture org', async () => {
  const { snapshot, errors } = await aggregate({ mapDir: mapDir(), fetchManifest: fakeManifests(), now });
  assert.deepEqual(errors, []);
  assert.deepEqual(validate(snapshot, loadSchema('snapshot')).errors, []);
  assert.equal(snapshot.consumerIndex['orders-svc/order-events'].length, 2);
  assert.equal(snapshot.generatedAt, NOW.toISOString());
  assert.equal(snapshot.mapCommit, undefined);
  const expected = buildFixtureSnapshot();
  for (const key of ['repos', 'consumerIndex', 'teams', 'glossary', 'rules', 'repoHosts']) assert.deepEqual(snapshot[key], expected[key], key);
  assert.deepEqual(snapshot.fetchErrors, []);
});

test('failed fetch keeps previous entry and records fetchErrors', async () => {
  const dir = mapDir();
  const first = await aggregate({ mapDir: dir, fetchManifest: fakeManifests(), now });
  saveSnapshot(dir, first.snapshot);

  const second = await aggregate({
    mapDir: dir,
    fetchManifest: fakeManifests({ 'billing-svc': fail('HTTP 502'), 'notify-svc': fail('invalid manifest: bad') }),
    now: () => at('11'),
  });
  assert.deepEqual(second.errors, []);
  assert.deepEqual(second.snapshot.repos['billing-svc'], first.snapshot.repos['billing-svc']);
  assert.deepEqual(second.snapshot.repos['notify-svc'], first.snapshot.repos['notify-svc']);
  assert.deepEqual(second.snapshot.fetchErrors, [
    { repo: 'billing-svc', error: 'HTTP 502', at: at('11').toISOString() },
    { repo: 'notify-svc', error: 'invalid manifest: bad', at: at('11').toISOString() },
  ]);
  assert.equal(second.snapshot.consumerIndex['orders-svc/order-events'].length, 2);
  assert.deepEqual(second.summary, { fetched: ['orders-svc', 'shared-money'], failed: ['billing-svc', 'notify-svc'] });
});

test('still-failing repo keeps its first failure time; recovery clears the entry', async () => {
  const dir = mapDir();
  const a = await aggregate({ mapDir: dir, fetchManifest: fakeManifests({ 'billing-svc': fail('down') }), now: () => at('10') });
  saveSnapshot(dir, a.snapshot);
  const b = await aggregate({ mapDir: dir, fetchManifest: fakeManifests({ 'billing-svc': fail('still down') }), now: () => at('11') });
  assert.deepEqual(b.snapshot.fetchErrors, [{ repo: 'billing-svc', error: 'still down', at: at('10').toISOString() }]);
  assert.equal(b.snapshot.repos['billing-svc'], undefined);
  saveSnapshot(dir, b.snapshot);
  const c = await aggregate({ mapDir: dir, fetchManifest: fakeManifests(), now: () => at('12') });
  assert.deepEqual(c.snapshot.fetchErrors, []);
  assert.ok(c.snapshot.repos['billing-svc']);
});

test('a thrown fetch is recorded as a failure', async () => {
  const { snapshot } = await aggregate({
    mapDir: mapDir(),
    fetchManifest: fakeManifests({
      'notify-svc': () => {
        throw new Error('boom');
      },
    }),
    now,
  });
  assert.deepEqual(snapshot.fetchErrors.map((e) => [e.repo, e.error]), [['notify-svc', 'boom']]);
});

test('repo removed from repos.json is dropped, with its fetch error', async () => {
  const dir = mapDir();
  const first = await aggregate({ mapDir: dir, fetchManifest: fakeManifests({ 'notify-svc': fail('x') }), now });
  saveSnapshot(dir, first.snapshot);
  const repos = readJson(join(dir, 'repos.json')).filter((r) => r.id !== 'notify-svc');
  writeFileSync(join(dir, 'repos.json'), stableJson(repos));
  const { snapshot } = await aggregate({ mapDir: dir, fetchManifest: fakeManifests(), now });
  assert.deepEqual(Object.keys(snapshot.repos), ['billing-svc', 'orders-svc', 'shared-money']);
  assert.deepEqual(snapshot.fetchErrors, []);
});

test('an unreadable previous snapshot is ignored', async () => {
  const dir = mapDir();
  writeFileSync(join(dir, 'snapshot.json'), '{not json');
  const { snapshot, errors } = await aggregate({ mapDir: dir, fetchManifest: fakeManifests({ 'billing-svc': fail('x') }), now });
  assert.deepEqual(errors, []);
  assert.equal(snapshot.repos['billing-svc'], undefined);
});

test('invalid rules file fails with pointer', async () => {
  const dir = mapDir();
  writeFileSync(join(dir, 'rules', 'bad.json'), JSON.stringify({ policies: [{ contract: 'a/b', policy: 'nope' }] }));
  let fetched = false;
  const { snapshot, errors } = await aggregate({
    mapDir: dir,
    fetchManifest: async () => {
      fetched = true;
      return fail('x');
    },
    now,
  });
  assert.equal(snapshot, null);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^rules\/bad\.json: .*\/policies\/0\/policy/);
  assert.equal(fetched, false);
});

test('invalid, missing and unparseable map files are reported by name', async () => {
  const dir = mapDir();
  writeFileSync(join(dir, 'repos.json'), JSON.stringify([{ id: 'x', url: 'u', host: 'svn' }]));
  writeFileSync(join(dir, 'glossary.json'), '{oops');
  rmSync(join(dir, 'teams.json'));
  const { snapshot, errors } = await aggregate({ mapDir: dir, fetchManifest: fakeManifests(), now });
  assert.equal(snapshot, null);
  assert.equal(errors.length, 3);
  assert.match(errors[0], /^repos\.json: .*\/0\/host/);
  assert.match(errors[1], /^teams\.json: .*not found/);
  assert.match(errors[2], /^glossary\.json: /);
});

test('duplicate repo ids are rejected', async () => {
  const dir = mapDir();
  const repos = readJson(join(dir, 'repos.json'));
  writeFileSync(join(dir, 'repos.json'), stableJson([...repos, repos[0]]));
  const { snapshot, errors } = await aggregate({ mapDir: dir, fetchManifest: fakeManifests(), now });
  assert.equal(snapshot, null);
  assert.match(errors[0], /^repos\.json: duplicate repo id 'orders-svc'/);
});

test('rules files merge in filename order with arrays concatenated', async () => {
  const dir = mapDir();
  writeFileSync(join(dir, 'rules', 'a-first.json'), JSON.stringify({ policies: [{ contract: 'orders-svc/orders-api', policy: 'free' }] }));
  writeFileSync(
    join(dir, 'rules', 'z-last.json'),
    JSON.stringify({
      policies: [{ contract: 'billing-svc/invoice-rpc', policy: 'ack-by-anyone' }],
      duplication: [{ library: 'x', fileNames: ['money.ts'] }],
    }),
  );
  const { snapshot } = await aggregate({ mapDir: dir, fetchManifest: fakeManifests(), now });
  assert.deepEqual(snapshot.rules.policies.map((p) => p.contract), ['orders-svc/orders-api', 'billing-svc/invoice-rpc']);
  assert.deepEqual(snapshot.rules.duplication.map((d) => d.library), ['shared-money', 'x']);
  assert.equal(snapshot.rules.canonicalHomes.length, 1);
});

test('mapCommit is the map repo HEAD when the map is a git repo', async () => {
  const dir = makeRepo('system-map');
  const { snapshot } = await aggregate({ mapDir: dir, fetchManifest: fakeManifests(), now });
  assert.match(snapshot.mapCommit, /^[0-9a-f]{40}$/);
});

function sink() {
  let text = '';
  return {
    write(s) {
      text += s;
      return true;
    },
    get text() {
      return text;
    },
  };
}

function cliIo(cwd, fetchImpl, env = {}) {
  return { stdout: sink(), stderr: sink(), cwd, env: { PATH: process.env.PATH, ...env }, fetchImpl };
}

function ghFetch(calls = []) {
  const manifests = fixtureManifests();
  return async (url, init) => {
    calls.push({ url: String(url), headers: init?.headers ?? {} });
    const id = /\/repos\/acme\/([^/]+)\/contents/.exec(String(url))?.[1];
    if (id === 'notify-svc') return new Response('nope', { status: 500 });
    return new Response(JSON.stringify(manifests[id]), { status: 200 });
  };
}

test('cli prints stable snapshot without --write and summarises on stderr', async () => {
  const dir = mapDir();
  const io = cliIo(dir, ghFetch());
  assert.equal(await run(['aggregate', '--map', '.'], io), 0);
  const snapshot = JSON.parse(io.stdout.text);
  assert.equal(io.stdout.text, stableJson(snapshot));
  assert.deepEqual(Object.keys(snapshot.repos), ['billing-svc', 'orders-svc', 'shared-money']);
  assert.match(io.stderr.text, /3 ok/);
  assert.match(io.stderr.text, /1 failed/);
  assert.match(io.stderr.text, /notify-svc/);
  assert.equal(existsSync(join(dir, 'snapshot.json')), false);
});

test('cli --write writes snapshot.json and prints nothing to stdout', async () => {
  const dir = mapDir();
  const io = cliIo(dir, ghFetch());
  assert.equal(await run(['aggregate', '--map', dir, '--write'], io), 0);
  assert.equal(io.stdout.text, '');
  const text = readFileSync(join(dir, 'snapshot.json'), 'utf8');
  assert.equal(text, stableJson(JSON.parse(text)));
  assert.deepEqual(validate(JSON.parse(text), loadSchema('snapshot')).errors, []);
});

test('cli --json reports snapshot and summary', async () => {
  const io = cliIo(mapDir(), ghFetch());
  assert.equal(await run(['aggregate', '--map', '.', '--json'], io), 0);
  const out = JSON.parse(io.stdout.text);
  assert.equal(out.ok, true);
  assert.deepEqual(out.summary.failed, ['notify-svc']);
  assert.ok(out.snapshot.repos['orders-svc']);
});

test('cli sends GITHUB_TOKEN only to the configured API origin and never prints it', async () => {
  const calls = [];
  const io = cliIo(mapDir(), ghFetch(calls), { GITHUB_TOKEN: 'sekret-token' });
  assert.equal(await run(['aggregate', '--map', '.', '--json'], io), 0);
  assert.equal(calls.length, 4);
  assert.ok(calls.every((c) => c.headers.Authorization === 'Bearer sekret-token'));
  assert.ok(!io.stdout.text.includes('sekret-token') && !io.stderr.text.includes('sekret-token'));

  const calls2 = [];
  const io2 = cliIo(mapDir(), ghFetch(calls2), { GITHUB_TOKEN: 'sekret-token', GITHUB_API_URL: 'https://ghe.example.com/api/v3' });
  await run(['aggregate', '--map', '.', '--json'], io2);
  assert.equal(calls2.length, 4);
  assert.ok(calls2.every((c) => !c.headers.Authorization));
});

test('cli binds GITLAB_TOKEN to CI_API_V4_URL for gitlab repos', async () => {
  const dir = mapDir();
  const manifests = fixtureManifests();
  writeFileSync(
    join(dir, 'repos.json'),
    stableJson([{ id: 'orders-svc', url: 'https://gitlab.example.com/acme/orders-svc.git', host: 'gitlab' }]),
  );
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), headers: init?.headers ?? {} });
    return new Response(JSON.stringify(manifests['orders-svc']), { status: 200 });
  };
  const bound = cliIo(dir, fetchImpl, { GITLAB_TOKEN: 'gl-secret', CI_API_V4_URL: 'https://gitlab.example.com/api/v4' });
  assert.equal(await run(['aggregate', '--map', '.', '--json'], bound), 0);
  assert.equal(calls[0].headers['PRIVATE-TOKEN'], 'gl-secret');
  assert.ok(!bound.stdout.text.includes('gl-secret'));

  calls.length = 0;
  await run(['aggregate', '--map', '.', '--json'], cliIo(dir, fetchImpl, { GITLAB_TOKEN: 'gl-secret' }));
  assert.equal(calls[0].headers['PRIVATE-TOKEN'], undefined);
});

test('cli exits 1 and writes nothing when a map file is invalid', () => {
  const dir = mapDir();
  writeFileSync(join(dir, 'rules', 'bad.json'), '{"policies": 3}');
  const r = runCli(['aggregate', '--map', dir, '--write']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /rules\/bad\.json: .*policies/);
  assert.equal(existsSync(join(dir, 'snapshot.json')), false);
});

test('cli usage errors exit 2', () => {
  const noMap = runCli(['aggregate']);
  assert.equal(noMap.code, 2);
  assert.match(noMap.stderr, /--map/);
  assert.equal(runCli(['aggregate', '--map', mapDir(), '--write=1']).code, 2);
  assert.equal(runCli(['aggregate', '--map', join(tmpDir(), 'missing')]).code, 2);
});

test('templates are valid against the schemas', () => {
  assert.deepEqual(validate(readJson(join(templates, 'repos.json')), loadSchema('repos')).errors, []);
  assert.deepEqual(validate(readJson(join(templates, 'teams.json')), loadSchema('teams')).errors, []);
  assert.deepEqual(validate(readJson(join(templates, 'glossary.json')), loadSchema('glossary')).errors, []);
  assert.deepEqual(validate(readJson(join(templates, 'rules', 'default.json')), loadSchema('rules')).errors, []);
});

test('template workflow references pinned tag and ONTOLOGY_READ_TOKEN', () => {
  const wf = readFileSync(join(templates, '.github', 'workflows', 'aggregate.yml'), 'utf8');
  assert.match(wf, /system-ontology-v0\.1\.0/);
  assert.match(wf, /--depth 1/);
  assert.match(wf, /github\.com\/carloluisito\/system-ontology-plugin/);
  assert.match(wf, /GITHUB_TOKEN: \$\{\{ secrets\.ONTOLOGY_READ_TOKEN \}\}/);
  assert.match(wf, /repository_dispatch:\s*\n\s*types: \[ontology-manifest-changed\]/);
  assert.match(wf, /schedule:/);
  assert.match(wf, /workflow_dispatch:/);
  assert.match(wf, /contents: write/);
  assert.match(wf, /git diff --cached --quiet \|\|/);
  assert.match(wf, /ontology\.mjs aggregate --map \. --write/);
});

test('template gitlab pipeline pins the tag, uses GITLAB_TOKEN and the job token', () => {
  const ci = readFileSync(join(templates, '.gitlab-ci.yml'), 'utf8');
  assert.match(ci, /system-ontology-v0\.1\.0/);
  assert.match(ci, /--depth 1/);
  assert.match(ci, /\$CI_PIPELINE_SOURCE == "schedule"/);
  assert.match(ci, /\$CI_PIPELINE_SOURCE == "trigger"/);
  assert.match(ci, /CI_JOB_TOKEN/);
  assert.match(ci, /git diff --cached --quiet \|\|/);
  assert.match(ci, /ontology\.mjs aggregate --map \. --write/);
});

test('template README documents token scopes and setup', () => {
  const readme = readFileSync(join(templates, 'README.md'), 'utf8');
  for (const s of ['ONTOLOGY_READ_TOKEN', 'Contents', 'Members', 'read_api', 'read_repository', 'GITLAB_TOKEN', 'Allow Git push requests to the repository']) {
    assert.ok(readme.includes(s), s);
  }
});

test('snapshot carries repoHosts from repos.json, including project, and drops removed repos', async () => {
  const dir = mapDir();
  const repos = readJson(join(dir, 'repos.json')).map((r) => (r.id === 'billing-svc' ? { ...r, url: 'https://ghe.corp.example/acme/billing-svc.git', project: 'acme/billing-svc' } : r));
  writeFileSync(join(dir, 'repos.json'), stableJson(repos.filter((r) => r.id !== 'notify-svc')));
  const { snapshot, errors } = await aggregate({ mapDir: dir, fetchManifest: fakeManifests(), now });
  assert.deepEqual(errors, []);
  assert.deepEqual(validate(snapshot, loadSchema('snapshot')).errors, []);
  assert.deepEqual(snapshot.repoHosts, {
    'billing-svc': { host: 'github', url: 'https://ghe.corp.example/acme/billing-svc.git', project: 'acme/billing-svc' },
    'orders-svc': { host: 'github', url: 'https://github.com/acme/orders-svc.git' },
    'shared-money': { host: 'github', url: 'https://github.com/acme/shared-money.git' },
  });
});

test('a manifest naming another repo or publishing a foreign contract id is a fetch error and keeps the previous entry', async () => {
  const dir = mapDir();
  const first = await aggregate({ mapDir: dir, fetchManifest: fakeManifests(), now });
  saveSnapshot(dir, first.snapshot);

  const manifests = fixtureManifests();
  const foreign = structuredClone(manifests['billing-svc']);
  foreign.publishes.push({ id: 'orders-svc/orders-api', kind: 'http', sources: ['copy.yaml'], elements: [], policy: 'free', source: 'manual' });
  const renamed = structuredClone(manifests['notify-svc']);
  renamed.repo.id = 'orders-svc';
  const second = await aggregate({
    mapDir: dir,
    fetchManifest: fakeManifests({ 'billing-svc': { ok: true, manifest: foreign }, 'notify-svc': { ok: true, manifest: renamed } }),
    now: () => at('11'),
  });
  assert.deepEqual(second.errors, []);
  assert.deepEqual(second.snapshot.fetchErrors.map((e) => [e.repo, e.error]), [
    ['billing-svc', "manifest publishes 'orders-svc/orders-api' outside 'billing-svc/'"],
    ['notify-svc', "manifest repo.id 'orders-svc' does not match 'notify-svc'"],
  ]);
  assert.deepEqual(second.snapshot.repos['billing-svc'], first.snapshot.repos['billing-svc']);
  assert.deepEqual(second.snapshot.repos['notify-svc'], first.snapshot.repos['notify-svc']);
  assert.deepEqual(second.summary.failed, ['billing-svc', 'notify-svc']);
});

test('a rerun that changes nothing keeps the previous generatedAt for up to 24 hours', async () => {
  const dir = mapDir();
  const first = await aggregate({ mapDir: dir, fetchManifest: fakeManifests(), now: () => at('10') });
  saveSnapshot(dir, first.snapshot);

  const same = await aggregate({ mapDir: dir, fetchManifest: fakeManifests(), now: () => at('11') });
  assert.equal(same.snapshot.generatedAt, at('10').toISOString());
  assert.equal(stableJson(same.snapshot), stableJson(first.snapshot), 'an unchanged run writes identical bytes');

  const changed = await aggregate({ mapDir: dir, fetchManifest: fakeManifests({ 'billing-svc': fail('down') }), now: () => at('11') });
  assert.equal(changed.snapshot.generatedAt, at('11').toISOString());

  const dayLater = await aggregate({ mapDir: dir, fetchManifest: fakeManifests(), now: () => new Date('2026-11-29T10:00:00.000Z') });
  assert.equal(dayLater.snapshot.generatedAt, '2026-11-29T10:00:00.000Z');
});

test('the kept timestamp ignores a moved map HEAD', async () => {
  const dir = makeRepo('system-map');
  const first = await aggregate({ mapDir: dir, fetchManifest: fakeManifests(), now: () => at('10') });
  saveSnapshot(dir, first.snapshot);
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'move'], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const second = await aggregate({ mapDir: dir, fetchManifest: fakeManifests(), now: () => at('11') });
  assert.equal(second.snapshot.generatedAt, first.snapshot.generatedAt);
  assert.equal(second.snapshot.mapCommit, first.snapshot.mapCommit);
});
