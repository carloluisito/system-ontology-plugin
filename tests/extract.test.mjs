import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { detectContracts, extractRepo, kebab } from '../lib/extract/index.mjs';
import { loadSchema, validate } from '../lib/schema.mjs';
import { makeRepo, runCli, tmpDir } from './helpers.mjs';

const FIXTURES = ['orders-svc', 'billing-svc', 'notify-svc', 'shared-money'];
const MONEY = [{ id: 'shared-money', packages: [{ ecosystem: 'npm', name: '@acme/money' }, { ecosystem: 'maven', name: 'com.acme:money' }] }];

const manifestOf = (repo) => JSON.parse(readFileSync(join(repo, '.ontology', 'manifest.json'), 'utf8'));
const putManifest = (repo, manifest) => writeFileSync(join(repo, '.ontology', 'manifest.json'), JSON.stringify(manifest));
const put = (repo, rel, text) => {
  const file = join(repo, rel);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text);
};
const byId = (manifest, id) => manifest.publishes.find((p) => p.id === id);
const withAnchor = (repo) => {
  const spec = readFileSync(join(repo, 'api', 'openapi.yaml'), 'utf8');
  put(repo, 'api/openapi.yaml', `${spec}x-shared: &anchor\n  a: 1\n`);
};

const ADMIN_SPEC = `openapi: 3.0.3
info:
  title: Admin
  version: 1.0.0
paths:
  /admin/ping:
    get:
      responses:
        '200':
          description: pong
`;

test('extract orders-svc preserves declared contract ids', () => {
  const repo = makeRepo('orders-svc');
  const { manifest, warnings } = extractRepo(repo, manifestOf(repo));
  assert.deepEqual(warnings, []);
  assert.deepEqual(manifest.publishes.map((p) => p.id), ['orders-svc/orders-api', 'orders-svc/order-events']);
  assert.deepEqual(byId(manifest, 'orders-svc/orders-api').elements, ['GET /orders/{id}', 'POST /orders']);
  assert.deepEqual(byId(manifest, 'orders-svc/order-events').elements, ['event:OrderPlaced']);
  assert.deepEqual(manifest.elementSchemas['POST /orders'], ['NewOrder', 'Order']);
});

test('new contract file gets stem id', () => {
  const repo = makeRepo('orders-svc');
  put(repo, 'api/admin-openapi.yaml', ADMIN_SPEC);
  const { manifest } = extractRepo(repo, manifestOf(repo));
  const added = byId(manifest, 'orders-svc/admin-openapi');
  assert.equal(added.kind, 'http');
  assert.equal(added.service, 'orders');
  assert.deepEqual(added.sources, ['api/admin-openapi.yaml']);
  assert.deepEqual(added.elements, ['GET /admin/ping']);
  assert.equal(added.source, 'extracted');
});

test('manual consumes preserved', () => {
  const repo = makeRepo('billing-svc');
  const existing = manifestOf(repo);
  existing.publishes.push({ id: 'billing-svc/legacy', kind: 'http', sources: ['docs/legacy.txt'], elements: ['GET /legacy'], source: 'manual' });
  const { manifest } = extractRepo(repo, existing);
  assert.equal(manifest.consumes.length, 2);
  assert.deepEqual(manifest.consumes, existing.consumes);
  assert.deepEqual(byId(manifest, 'billing-svc/legacy'), existing.publishes[1]);
});

test('manual contract sources are not re-detected as new contracts', () => {
  const repo = makeRepo('orders-svc');
  put(repo, 'api/admin-openapi.yaml', ADMIN_SPEC);
  const existing = manifestOf(repo);
  existing.publishes.push({ id: 'orders-svc/admin', kind: 'http', sources: ['api/admin-openapi.yaml'], elements: ['GET /hand'], source: 'manual' });
  const { manifest } = extractRepo(repo, existing);
  assert.equal(manifest.publishes.length, 3);
  assert.deepEqual(byId(manifest, 'orders-svc/admin').elements, ['GET /hand']);
});

test('extracted contract keeps policy and formerly, and listed sources are used whatever their name', () => {
  const repo = makeRepo('orders-svc');
  put(repo, 'docs/public.yaml', ADMIN_SPEC);
  const existing = manifestOf(repo);
  existing.publishes.push({ id: 'orders-svc/admin', kind: 'http', sources: ['docs/public.yaml'], elements: [], policy: 'free', formerly: ['orders-svc/old'], source: 'extracted' });
  const { manifest } = extractRepo(repo, existing);
  const entry = byId(manifest, 'orders-svc/admin');
  assert.equal(entry.policy, 'free');
  assert.deepEqual(entry.formerly, ['orders-svc/old']);
  assert.deepEqual(entry.elements, ['GET /admin/ping']);
});

test('several sources of one contract are unioned', () => {
  const repo = makeRepo('orders-svc');
  put(repo, 'api/second.yaml', ADMIN_SPEC);
  const existing = manifestOf(repo);
  byId(existing, 'orders-svc/orders-api').sources.push('api/second.yaml');
  const { manifest } = extractRepo(repo, existing);
  assert.deepEqual(byId(manifest, 'orders-svc/orders-api').elements, ['GET /admin/ping', 'GET /orders/{id}', 'POST /orders']);
});

test('each unlisted proto file is its own contract and stems are de-duplicated', () => {
  const repo = makeRepo('notify-svc');
  const proto = 'syntax = "proto3";\nmessage Ping { string id = 1; }\nservice Pinger { rpc Ping(Ping) returns (Ping); }\n';
  put(repo, 'a/Ping.proto', proto);
  put(repo, 'b/ping.proto', proto);
  const { manifest } = extractRepo(repo, manifestOf(repo));
  assert.deepEqual(manifest.publishes.map((p) => p.id), ['notify-svc/ping', 'notify-svc/ping-2']);
  assert.deepEqual(manifest.publishes.map((p) => p.sources[0]), ['a/Ping.proto', 'b/ping.proto']);
});

test('untitled event schema is named from its file stem and not-a-spec json is ignored', () => {
  const repo = makeRepo('notify-svc');
  put(repo, 'events/user-signed-up.schema.json', '{"type":"object"}');
  put(repo, 'config/openapi-generator.json', '{"generatorName":"java"}');
  const { manifest, warnings } = extractRepo(repo, manifestOf(repo));
  assert.deepEqual(warnings, []);
  assert.equal(manifest.publishes.length, 1);
  assert.equal(manifest.publishes[0].id, 'notify-svc/user-signed-up');
  assert.deepEqual(manifest.publishes[0].elements, ['event:UserSignedUp']);
});

test('detectContracts walks recursively, skips vendored directories and classifies by name', () => {
  const repo = makeRepo('notify-svc');
  put(repo, 'svc/openapi.json', '{}');
  put(repo, 'svc/swagger.yml', '');
  put(repo, 'p/x.proto', '');
  put(repo, 'e/asyncapi.yaml', '');
  put(repo, 'e/thing.schema.json', '{}');
  put(repo, 'node_modules/pkg/openapi.yaml', '');
  put(repo, 'vendor/v.proto', '');
  put(repo, 'dist/d.schema.json', '{}');
  const found = detectContracts(repo).map((c) => `${c.kind}:${c.sources[0]}`);
  assert.deepEqual(found, ['event:e/asyncapi.yaml', 'event:e/thing.schema.json', 'grpc:p/x.proto', 'http:svc/openapi.json', 'http:svc/swagger.yml']);
});

test('dependsOn is matched against known libraries and kept while the package is still used', () => {
  const repo = makeRepo('billing-svc');
  const bare = { ...manifestOf(repo), dependsOn: [] };
  assert.deepEqual(extractRepo(repo, bare).manifest.dependsOn, []);
  const withLibs = extractRepo(repo, bare, { knownLibraries: MONEY }).manifest.dependsOn;
  assert.deepEqual(withLibs, [{ library: 'shared-money', ecosystem: 'maven', package: 'com.acme:money', service: 'billing', source: 'extracted' }]);
  assert.deepEqual(extractRepo(repo, { ...bare, dependsOn: withLibs }).manifest.dependsOn, withLibs);
});

test('unsupported yaml becomes warning and the contract keeps its previous elements', () => {
  const repo = makeRepo('orders-svc');
  withAnchor(repo);
  const existing = manifestOf(repo);
  const { manifest, warnings } = extractRepo(repo, existing);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^api\/openapi\.yaml: unsupported YAML \(anchor\) at line \d+/);
  assert.deepEqual(byId(manifest, 'orders-svc/orders-api'), byId(existing, 'orders-svc/orders-api'));
  assert.deepEqual(manifest.elementSchemas['GET /orders/{id}'], ['Order']);
});

test('a new contract file that fails to parse is skipped with a warning', () => {
  const repo = makeRepo('orders-svc');
  put(repo, 'proto/bad.proto', 'syntax = "proto3";\nmessage {\n');
  const { manifest, warnings } = extractRepo(repo, manifestOf(repo));
  assert.equal(manifest.publishes.length, 2);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^proto\/bad\.proto: .*line/);
});

test('fixture manifests match extraction exactly and validate against the manifest schema', () => {
  const schema = loadSchema('manifest');
  for (const name of FIXTURES) {
    const repo = makeRepo(name);
    const { manifest } = extractRepo(repo, manifestOf(repo), { knownLibraries: MONEY });
    assert.deepEqual(validate(manifest, schema).errors, [], name);
    assert.deepEqual(manifest, manifestOf(repo), `${name} committed manifest is stale`);
  }
});

test('extract without a manifest builds one from config and detected files', () => {
  const repo = makeRepo('orders-svc');
  rmSync(join(repo, '.ontology', 'manifest.json'));
  const r = runCli(['extract', '--json'], { cwd: repo });
  assert.equal(r.code, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.written, false);
  assert.equal(out.manifest.repo.id, 'orders-svc');
  assert.deepEqual(out.manifest.publishes.map((p) => p.id), ['orders-svc/openapi', 'orders-svc/order-placed']);
  assert.deepEqual(validate(out.manifest, loadSchema('manifest')).errors, []);
});

test('extract --write creates the manifest and check then passes', () => {
  const repo = makeRepo('notify-svc');
  put(repo, 'api/admin-openapi.yaml', ADMIN_SPEC);
  const first = runCli(['extract', '--write'], { cwd: repo });
  assert.equal(first.code, 0);
  assert.equal(byId(manifestOf(repo), 'notify-svc/admin-openapi').kind, 'http');
  assert.equal(first.stdout, readFileSync(join(repo, '.ontology', 'manifest.json'), 'utf8'));
  assert.equal(runCli(['check'], { cwd: repo }).code, 0);
});

test('extract --libraries adds dependsOn for known libraries', () => {
  const repo = makeRepo('orders-svc');
  putManifest(repo, { ...manifestOf(repo), dependsOn: [] });
  const libs = join(tmpDir('so-libs-'), 'libs.json');
  writeFileSync(libs, JSON.stringify(MONEY));
  const r = runCli(['extract', '--json', '--libraries', libs], { cwd: repo });
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.stdout).manifest.dependsOn.map((d) => d.library), ['shared-money']);
});

test('check passes on fresh extract', () => {
  for (const name of FIXTURES) {
    const r = runCli(['check'], { cwd: makeRepo(name) });
    assert.equal(r.code, 0, `${name}: ${r.stdout}${r.stderr}`);
  }
});

test('check fails after OpenAPI change', () => {
  const repo = makeRepo('orders-svc');
  const file = join(repo, 'api', 'openapi.yaml');
  const cancel = "  /orders/{id}/cancel:\n    post:\n      responses:\n        '204':\n          description: Cancelled\n";
  writeFileSync(file, readFileSync(file, 'utf8').replace('  /orders:\n', `${cancel}  /orders:\n`));
  const r = runCli(['check'], { cwd: repo });
  assert.equal(r.code, 1);
  assert.match(r.stdout, /orders-svc\/orders-api/);
  assert.match(r.stdout, /\+POST \/orders\/\{id\}\/cancel/);
  const json = JSON.parse(runCli(['check', '--json'], { cwd: repo }).stdout);
  assert.equal(json.ok, false);
  assert.ok(json.differences.some((d) => d.field === 'publishes' && d.id === 'orders-svc/orders-api'));
});

test('check ignores manual entries and reports a changed CODEOWNERS', () => {
  const repo = makeRepo('billing-svc');
  const existing = manifestOf(repo);
  existing.consumes[0].uses = ['GET /something/else'];
  putManifest(repo, existing);
  assert.equal(runCli(['check'], { cwd: repo }).code, 0);
  writeFileSync(join(repo, 'CODEOWNERS'), '* @acme/billing @acme/platform\n');
  const r = runCli(['check'], { cwd: repo });
  assert.equal(r.code, 1);
  assert.match(r.stdout, /owners/);
});

test('check reports a new unlisted contract file and a missing manifest', () => {
  const repo = makeRepo('orders-svc');
  put(repo, 'api/admin-openapi.yaml', ADMIN_SPEC);
  const drift = runCli(['check'], { cwd: repo });
  assert.equal(drift.code, 1);
  assert.match(drift.stdout, /orders-svc\/admin-openapi/);

  const bare = tmpDir('so-nomanifest-');
  mkdirSync(join(bare, '.git'));
  const missing = runCli(['check'], { cwd: bare });
  assert.equal(missing.code, 1);
  assert.match(missing.stdout, /missing/);
});

test('check fails when an extracted contract source cannot be read', () => {
  const repo = makeRepo('orders-svc');
  withAnchor(repo);
  const r = runCli(['check'], { cwd: repo });
  assert.equal(r.code, 1);
  assert.match(r.stdout, /publishes orders-svc\/orders-api: source unreadable: api\/openapi\.yaml: unsupported YAML/);
  assert.match(r.stderr, /warning: api\/openapi\.yaml: unsupported YAML/);
});

test('check fails when an anchor hides a real change in the same edit', () => {
  const repo = makeRepo('orders-svc');
  const file = join(repo, 'api', 'openapi.yaml');
  const cancel = "  /orders/{id}/cancel:\n    post:\n      responses:\n        '204':\n          description: Cancelled\n";
  const edited = readFileSync(file, 'utf8').replace('  /orders:\n', `${cancel}  /orders:\n`);
  writeFileSync(file, `${edited}x-shared: &anchor\n  a: 1\n`);
  const json = JSON.parse(runCli(['check', '--json'], { cwd: repo }).stdout);
  assert.equal(json.ok, false);
  assert.ok(json.differences.some((d) => d.field === 'publishes' && d.id === 'orders-svc/orders-api' && /source unreadable/.test(d.detail)));
});

test('check fails when a source file was deleted, without leaking absolute paths', () => {
  const repo = makeRepo('orders-svc');
  rmSync(join(repo, 'api', 'openapi.yaml'));
  const r = runCli(['check', '--json'], { cwd: repo });
  assert.equal(r.code, 1);
  const json = JSON.parse(r.stdout);
  assert.deepEqual(json.warnings, ['api/openapi.yaml: file not found']);
  assert.deepEqual(json.differences, [{ field: 'publishes', id: 'orders-svc/orders-api', detail: 'source unreadable: api/openapi.yaml: file not found' }]);
  const extract = runCli(['extract'], { cwd: repo });
  assert.equal(extract.code, 0);
  assert.match(extract.stderr, /warning: api\/openapi\.yaml: file not found/);
});

test('lib-api contract is auto-created from libraries[].apiFile when undeclared', () => {
  const repo = makeRepo('shared-money');
  const existing = { ...manifestOf(repo), publishes: [] };
  const { manifest, warnings } = extractRepo(repo, existing);
  assert.deepEqual(warnings, []);
  assert.deepEqual(manifest.publishes, [{ id: 'shared-money/shared-money-api', kind: 'lib-api', sources: ['api.json'], elements: ['symbol:formatMoney', 'symbol:parseMoney'], source: 'extracted' }]);
});

test('declared lib-api contract keeps its id and regenerates elements from api.json', () => {
  const repo = makeRepo('shared-money');
  const existing = manifestOf(repo);
  put(repo, 'api.json', JSON.stringify({ symbols: [{ kind: 'function', name: 'formatMoney', signature: 'formatMoney(): string' }] }));
  const { manifest } = extractRepo(repo, existing);
  assert.equal(manifest.publishes.length, 1);
  assert.equal(manifest.publishes[0].id, 'shared-money/money-api');
  assert.deepEqual(manifest.publishes[0].elements, ['symbol:formatMoney']);
});

test('check fails when api.json of an undeclared library contract is invalid or missing', () => {
  const repo = makeRepo('shared-money');
  putManifest(repo, { ...manifestOf(repo), publishes: [] });
  put(repo, 'api.json', '{nope');
  const r = runCli(['check', '--json'], { cwd: repo });
  assert.equal(r.code, 1);
  assert.ok(JSON.parse(r.stdout).differences.some((d) => d.id === 'shared-money/shared-money-api' && /source unreadable: api\.json/.test(d.detail)));
  rmSync(join(repo, 'api.json'));
  assert.match(runCli(['check'], { cwd: repo }).stdout, /api\.json: file not found/);
});

test('boolean flags reject inline values', () => {
  const repo = makeRepo('notify-svc');
  for (const args of [['check', '--json=false'], ['extract', '--write=0']]) {
    const r = runCli(args, { cwd: repo });
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.stderr, /does not take a value/);
  }
});

test('commands outside a git repo or with bad options exit 2', () => {
  const r = runCli(['extract'], { cwd: tmpDir('so-outside-') });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /not inside a git repository/);
  const repo = makeRepo('notify-svc');
  assert.equal(runCli(['check', '--nope'], { cwd: repo }).code, 2);
  assert.equal(runCli(['extract', '--libraries'], { cwd: repo }).code, 2);
  assert.equal(runCli(['extract', '--libraries', 'missing.json'], { cwd: repo }).code, 2);
});

test('kebab handles camelCase, separators and punctuation', () => {
  assert.equal(kebab('adminAPI_v2'), 'admin-api-v2');
  assert.equal(kebab('Order Placed.v1'), 'order-placed-v1');
});
