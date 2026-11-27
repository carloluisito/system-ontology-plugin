import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { clearAcks, hasAck, recordAck } from '../lib/acks.mjs';
import { ask } from '../lib/ask.mjs';
import { loadContext } from '../lib/cache.mjs';
import { diffContract } from '../lib/diff/index.mjs';
import { readFileAtRef } from '../lib/git.mjs';
import { impactForContract, impactForFile, impactForWorkingTree } from '../lib/impact.mjs';
import { formatReport } from '../lib/format.mjs';
import { readJson } from '../lib/json.mjs';
import { pendingPaths, readPending, recordPending } from '../lib/pending.mjs';
import { where } from '../lib/where.mjs';
import { buildFixtureSnapshot, makeRepo, makeSyncedRepo, runCli, tmpDir } from './helpers.mjs';

const ORDERS_SPEC = 'api/openapi.yaml';
const read = (repoRoot, rel) => readFileSync(join(repoRoot, rel), 'utf8');
const write = (repoRoot, rel, text) => {
  mkdirSync(join(repoRoot, rel, '..'), { recursive: true });
  writeFileSync(join(repoRoot, rel), text);
};
const without = (text, re) => {
  const next = text.replace(re, '');
  assert.notEqual(next, text, 'fixture edit did not apply');
  return next;
};
const repos = (report) => report.consumers.map((c) => c.repo);

function ordersCtx(options) {
  const { repoRoot } = makeSyncedRepo('orders-svc', options);
  return { repoRoot, ctx: loadContext(repoRoot) };
}

test('removing currency is breaking and lists billing-svc with its team', () => {
  const { repoRoot, ctx } = ordersCtx();
  const newText = without(read(repoRoot, ORDERS_SPEC), /^\s+currency:\r?\n\s+type: string\r?\n/m);
  const report = impactForFile(ctx, ORDERS_SPEC, { newText });
  assert.equal(report.contractId, 'orders-svc/orders-api');
  assert.equal(report.kind, 'http');
  assert.equal(report.policy, 'breaking-needs-consumer-ack');
  assert.equal(report.classification, 'breaking');
  assert.ok(report.changes.some((c) => c.change === 'breaking' && c.element.startsWith('schema:Order')));
  assert.deepEqual(report.consumers, [{ repo: 'billing-svc', service: 'billing', team: '@acme/billing' }]);
  assert.deepEqual(report.sources, [ORDERS_SPEC]);
  assert.deepEqual(Object.keys(report.snapshot), ['commit', 'ageDays', 'stale', 'fetchErrors']);
  assert.equal(report.snapshot.fetchErrors, 0);
  assert.match(report.snapshot.commit, /^[0-9a-f]{40}$/);
  assert.equal(report.snapshot.stale, false);
});

test('adding an operation is additive and lists no consumers', () => {
  const { repoRoot, ctx } = ordersCtx();
  const newText = `${read(repoRoot, ORDERS_SPEC).replace(/\s*$/, '\n')}`.replace(
    '  /orders:\n',
    '  /orders/{id}/cancel:\n    post:\n      operationId: cancelOrder\n      responses:\n        \'204\':\n          description: Cancelled\n  /orders:\n',
  );
  const report = impactForFile(ctx, ORDERS_SPEC, { newText });
  assert.equal(report.classification, 'additive');
  assert.ok(report.changes.some((c) => c.element === 'POST /orders/{id}/cancel' && c.rule === 'added-operation'));
  assert.deepEqual(report.consumers, []);
});

test('invalid YAML is unknown and lists every consumer', () => {
  const { ctx } = ordersCtx();
  const report = impactForFile(ctx, ORDERS_SPEC, { newText: 'paths: [unclosed' });
  assert.equal(report.classification, 'unknown');
  assert.deepEqual(report.changes, []);
  assert.match(report.error, /could not be parsed/);
  assert.ok(!report.error.includes(ctx.repoRoot));
  assert.deepEqual(repos(report), ['billing-svc']);
});

test('affected filter keeps consumers that use the changed operation only', () => {
  const { repoRoot, ctx } = ordersCtx();
  const newText = without(read(repoRoot, ORDERS_SPEC), /^\s+items:\r?\n\s+type: array\r?\n\s+items:\r?\n\s+type: object\r?\n\s+properties:\r?\n\s+sku:\r?\n\s+type: string\r?\n/m)
    .replace('      required:\n        - items\n', '      required:\n        - items\n        - note\n');
  const report = impactForFile(ctx, ORDERS_SPEC, { newText });
  assert.equal(report.classification, 'breaking');
  assert.deepEqual(report.consumers, []);
});

test('an event schema change reaches both event consumers', () => {
  const { repoRoot, ctx } = ordersCtx();
  const text = read(repoRoot, 'events/order-placed.schema.json');
  const schema = JSON.parse(text);
  delete schema.properties.total;
  schema.required = schema.required.filter((r) => r !== 'total');
  const report = impactForFile(ctx, 'events/order-placed.schema.json', { newText: JSON.stringify(schema) });
  assert.equal(report.contractId, 'orders-svc/order-events');
  assert.equal(report.classification, 'breaking');
  assert.deepEqual(repos(report), ['billing-svc', 'notify-svc']);
});

test('files that are not contract sources have no report', () => {
  const { ctx } = ordersCtx();
  assert.equal(impactForFile(ctx, 'README.md'), null);
  assert.equal(impactForFile({ snapshot: null }, ORDERS_SPEC), null);
});

test('a deleted contract file removes every operation', () => {
  const { ctx } = ordersCtx();
  const report = impactForFile(ctx, ORDERS_SPEC, { newText: null });
  assert.equal(report.classification, 'breaking');
  assert.ok(report.changes.some((c) => c.rule === 'removed-operation'));
});

test('impactForFile reads the working copy and diffs against HEAD by default', () => {
  const { repoRoot, ctx } = ordersCtx();
  assert.equal(impactForFile(ctx, ORDERS_SPEC).classification, 'neutral');
  write(repoRoot, ORDERS_SPEC, without(read(repoRoot, ORDERS_SPEC), /^\s+currency:\r?\n\s+type: string\r?\n/m));
  assert.equal(impactForFile(ctx, ORDERS_SPEC).classification, 'breaking');
});

test('impactForWorkingTree merges tracked and untracked changes into one report per contract', () => {
  const { repoRoot, ctx } = ordersCtx();
  assert.deepEqual(impactForWorkingTree(ctx), []);
  write(repoRoot, ORDERS_SPEC, without(read(repoRoot, ORDERS_SPEC), /^\s+currency:\r?\n\s+type: string\r?\n/m));
  write(repoRoot, 'notes.txt', 'unrelated');
  const reports = impactForWorkingTree(ctx);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].contractId, 'orders-svc/orders-api');
  assert.equal(reports[0].classification, 'breaking');
});

test('impactForContract diffs every source of a contract published here', () => {
  const { repoRoot, ctx } = ordersCtx();
  write(repoRoot, 'events/order-placed.schema.json', '{ not json');
  const report = impactForContract(ctx, 'orders-svc/order-events');
  assert.equal(report.classification, 'unknown');
  assert.equal(impactForContract(ctx, 'billing-svc/invoice-rpc'), null);
  assert.equal(impactForContract(ctx, 'nope/nothing'), null);
});

test('library api.json edits are diffed, other public paths are not contract edits', () => {
  const { repoRoot } = makeSyncedRepo('shared-money');
  const ctx = loadContext(repoRoot);
  assert.equal(impactForFile(ctx, 'src/money.ts', { newText: 'export {}' }), null);
  const api = JSON.parse(read(repoRoot, 'api.json'));
  api.symbols = api.symbols.filter((s) => s.name !== 'parseMoney');
  const report = impactForFile(ctx, 'api.json', { newText: JSON.stringify(api) });
  assert.equal(report.contractId, 'shared-money/money-api');
  assert.equal(report.kind, 'lib-api');
  assert.equal(report.classification, 'breaking');
  assert.deepEqual(repos(report), ['billing-svc', 'orders-svc']);
});

test('a public-path edit in a library without apiFile is unknown and reaches its dependents', () => {
  const { repoRoot } = makeSyncedRepo('shared-money');
  const manifestPath = join(repoRoot, '.ontology', 'manifest.json');
  const manifest = readJson(manifestPath);
  delete manifest.libraries[0].apiFile;
  manifest.publishes = [];
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const ctx = loadContext(repoRoot);
  const report = impactForFile(ctx, 'src/money.ts', { newText: 'export {}' });
  assert.equal(report.contractId, 'library:shared-money');
  assert.equal(report.classification, 'unknown');
  assert.deepEqual(report.consumers, [
    { repo: 'billing-svc', service: 'billing', team: '@acme/billing' },
    { repo: 'orders-svc', service: 'orders', team: '@acme/orders' },
  ]);
  assert.equal(impactForFile(ctx, 'README.md'), null);
});

test('diffContract dispatches by kind', () => {
  const proto = readFileSync(new URL('./fixtures/org/billing-svc/proto/invoice.proto', import.meta.url), 'utf8');
  const grpc = diffContract({ kind: 'grpc' }, { oldText: proto, newText: proto.replace('rpc GetInvoice', 'rpc FetchInvoice'), relPath: 'proto/invoice.proto' });
  assert.equal(grpc.classification, 'breaking');
  assert.ok(grpc.changes.some((c) => c.element === 'rpc:InvoiceService.GetInvoice'));

  const api = readFileSync(new URL('./fixtures/org/shared-money/api.json', import.meta.url), 'utf8');
  const lib = diffContract({ kind: 'lib-api' }, { oldText: api, newText: '{"symbols": []}', relPath: 'api.json' });
  assert.equal(lib.classification, 'breaking');

  const event = readFileSync(new URL('./fixtures/org/orders-svc/events/order-placed.schema.json', import.meta.url), 'utf8');
  const same = diffContract({ kind: 'event' }, { oldText: event, newText: event, relPath: 'events/order-placed.schema.json' });
  assert.deepEqual(same, { classification: 'neutral', changes: [] });
});

test('diffContract: a new file is all additive; an unparseable old text diffs against empty with an error', () => {
  const api = readFileSync(new URL('./fixtures/org/shared-money/api.json', import.meta.url), 'utf8');
  const added = diffContract({ kind: 'lib-api' }, { oldText: null, newText: api, relPath: 'api.json' });
  assert.equal(added.classification, 'additive');
  assert.equal(added.error, undefined);

  const broken = diffContract({ kind: 'lib-api' }, { oldText: '{oops', newText: api, relPath: 'api.json' });
  assert.equal(broken.classification, 'additive');
  assert.match(broken.error, /previous version of api\.json could not be parsed/);

  const bad = diffContract({ kind: 'grpc' }, { oldText: null, newText: 'message {', relPath: 'x.proto' });
  assert.equal(bad.classification, 'unknown');
  assert.match(bad.error, /x\.proto/);
  assert.equal(diffContract({ kind: 'carrier-pigeon' }, { oldText: '', newText: '', relPath: 'x' }).classification, 'unknown');
});

test('acks: record, read back, expire after the ttl, tolerate missing or corrupt files', () => {
  const repoRoot = makeRepo('orders-svc');
  assert.equal(hasAck(repoRoot, 'api/openapi.yaml', 'impact'), false);
  recordAck(repoRoot, 'api\\openapi.yaml', 'impact');
  assert.equal(hasAck(repoRoot, 'api/openapi.yaml', 'impact'), true);
  assert.equal(hasAck(repoRoot, 'api/openapi.yaml', 'where'), false);
  assert.equal(hasAck(repoRoot, 'api/other.yaml', 'impact'), false);
  assert.equal(hasAck(repoRoot, 'api/openapi.yaml', 'impact', { ttlHours: 0 }), false);
  assert.equal(hasAck(repoRoot, 'api/openapi.yaml', 'impact', { now: () => Date.now() + 13 * 3600 * 1000 }), false);
  assert.equal(hasAck(repoRoot, 'api/openapi.yaml', 'impact', { now: () => Date.now() + 11 * 3600 * 1000 }), true);

  recordAck(repoRoot, 'src/a.ts', 'meaning:money');
  assert.equal(hasAck(repoRoot, 'src/a.ts', 'meaning:money'), true);
  assert.equal(hasAck(repoRoot, 'api/openapi.yaml', 'impact'), true);

  const file = join(repoRoot, '.git', 'system-ontology', 'acks.json');
  assert.ok(JSON.parse(readFileSync(file, 'utf8'))['impact\u0000api/openapi.yaml']);
  writeFileSync(file, '{corrupt');
  assert.equal(hasAck(repoRoot, 'api/openapi.yaml', 'impact'), false);
  recordAck(repoRoot, 'api/openapi.yaml', 'impact');
  assert.equal(hasAck(repoRoot, 'api/openapi.yaml', 'impact'), true);

  clearAcks(repoRoot);
  assert.equal(hasAck(repoRoot, 'api/openapi.yaml', 'impact'), false);
  clearAcks(repoRoot);
});

test('where resolves a path through the canonical-home rule', () => {
  const { ctx } = ordersCtx();
  assert.deepEqual(where(ctx, 'src/money/fmt.ts'), {
    repo: 'shared-money',
    path: 'src/',
    reason: 'src/money/fmt.ts matches a canonical-home rule for concept money',
    concept: 'money',
  });
  assert.equal(where(ctx, 'src/orders/handler.ts'), null);
});

test('where resolves a duplication-guarded file name to the library owner', () => {
  const snapshot = buildFixtureSnapshot({
    generatedAt: new Date().toISOString(),
    rules: { canonicalHomes: [], duplication: [{ library: 'shared-money', fileNames: ['money.ts'] }] },
  });
  const { ctx } = ordersCtx({ snapshot });
  const hit = where(ctx, 'lib/money.ts');
  assert.equal(hit.repo, 'shared-money');
  assert.equal(hit.path, 'src/');
  assert.match(hit.reason, /file name duplication guard for library shared-money/);
});

test('where resolves free text through glossary aliases', () => {
  const { ctx } = ordersCtx();
  const hit = where(ctx, 'currency rounding');
  assert.equal(hit.repo, 'shared-money');
  assert.equal(hit.concept, 'money');
  assert.equal(hit.path, 'src/');
  assert.match(hit.reason, /alias:currency/);
  assert.equal(where(ctx, 'warehouse shelving'), null);
  assert.equal(where(ctx, '   '), null);
});

test('ask: consumers of an event, case-insensitively, and of a contract id', () => {
  const { ctx } = ordersCtx();
  const { answer } = ask(ctx, 'consumers of OrderPlaced');
  assert.equal(answer.type, 'consumers');
  assert.equal(answer.contract, 'orders-svc/order-events');
  assert.equal(answer.element, 'event:OrderPlaced');
  assert.deepEqual(answer.consumers.map((c) => c.repo), ['billing-svc', 'notify-svc']);
  assert.equal(answer.consumers[0].team, '@acme/billing');
  assert.deepEqual(ask(ctx, 'Consumers of `event:orderplaced`?').answer.consumers.length, 2);
  assert.deepEqual(ask(ctx, 'who consumes orders-svc/orders-api').answer.consumers.map((c) => c.repo), ['billing-svc']);
  assert.match(ask(ctx, 'consumers of Nothing').hint, /no contract or event named 'Nothing'/);
});

test('ask: dependencies, owners, and glossary terms', () => {
  const { ctx } = ordersCtx();
  const depends = ask(ctx, 'what does billing depend on').answer;
  assert.deepEqual(depends.subject, { repo: 'billing-svc', service: 'billing' });
  assert.deepEqual(depends.consumes.map((c) => c.contract), ['orders-svc/orders-api', 'orders-svc/order-events']);
  assert.deepEqual(depends.libraries.map((l) => l.library), ['shared-money']);
  assert.deepEqual(ask(ctx, 'What does notify-svc depend on?').answer.consumes.length, 2);

  const owner = ask(ctx, 'who owns orders-svc').answer;
  assert.deepEqual(owner.owners, ['@acme/orders']);
  assert.deepEqual(owner.team, { id: 'orders', handle: '@acme/orders' });
  assert.deepEqual(ask(ctx, 'who owns billing').answer.owners, ['@acme/billing']);
  assert.deepEqual(ask(ctx, 'who owns api/openapi.yaml').answer.owners, ['@acme/orders']);
  assert.deepEqual(ask(ctx, 'who owns shared-money/src/money.ts').answer.owners, ['@acme/platform']);

  const concept = ask(ctx, 'what is currency').answer;
  assert.equal(concept.type, 'concept');
  assert.equal(concept.concept.id, 'money');
  assert.equal(ask(ctx, 'What is a money?').answer.concept.id, 'money');
  assert.match(ask(ctx, 'what is flux capacitance').hint, /no glossary concept/);
});

test('ask: unsupported questions return a hint', () => {
  const { ctx } = ordersCtx();
  const r = ask(ctx, 'how are you');
  assert.equal(r.answer, null);
  assert.match(r.hint, /^supported: /);
});

test('cli impact reports a change, records the ack, and ends with the snapshot line', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  write(repoRoot, ORDERS_SPEC, without(read(repoRoot, ORDERS_SPEC), /^\s+currency:\r?\n\s+type: string\r?\n/m));
  assert.equal(hasAck(repoRoot, ORDERS_SPEC, 'impact'), false);
  const r = runCli(['impact'], { cwd: repoRoot });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /orders-svc\/orders-api \(http\) policy breaking-needs-consumer-ack/);
  assert.match(r.stdout, /classification: breaking/);
  assert.match(r.stdout, /breaking [\w-]+ schema:Order/);
  assert.match(r.stdout, /billing-svc \(billing\) @acme\/billing/);
  assert.match(r.stdout, /snapshot [0-9a-f]{7} \(\d+d old\)\n$/);
  assert.ok(!r.stdout.includes('STALE'));
  assert.equal(hasAck(repoRoot, ORDERS_SPEC, 'impact'), true);
});

test('cli impact by path and by contract id, as JSON', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  const byPath = JSON.parse(runCli(['impact', ORDERS_SPEC, '--json'], { cwd: repoRoot }).stdout);
  assert.equal(byPath.length, 1);
  assert.equal(byPath[0].classification, 'neutral');
  const byId = JSON.parse(runCli(['impact', 'orders-svc/orders-api', '--json'], { cwd: repoRoot }).stdout);
  assert.deepEqual(byId, byPath);
  assert.equal(JSON.parse(runCli(['impact', 'README.md', '--json'], { cwd: repoRoot }).stdout).length, 0);
  const other = runCli(['impact', 'billing-svc/invoice-rpc'], { cwd: repoRoot });
  assert.equal(other.code, 2);
  assert.match(other.stderr, /published by another repo/);
});

test('cli impact marks a stale snapshot', () => {
  const old = buildFixtureSnapshot({ generatedAt: '2020-01-01T00:00:00.000Z' });
  const { repoRoot } = makeSyncedRepo('orders-svc', { snapshot: old });
  const r = runCli(['impact'], { cwd: repoRoot });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /no contract changes in the working tree\nsnapshot [0-9a-f]{7} \(\d+d old\) STALE\n$/);
});

test('cli where records a where ack for paths only', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  const path = runCli(['where', 'src/money/fmt.ts'], { cwd: repoRoot });
  assert.equal(path.code, 0, path.stderr);
  assert.match(path.stdout, /home: shared-money src\//);
  assert.match(path.stdout, /snapshot [0-9a-f]{7} \(\d+d old\)\n$/);
  assert.equal(hasAck(repoRoot, 'src/money/fmt.ts', 'where'), true);

  const text = JSON.parse(runCli(['where', 'currency', 'rounding', '--json'], { cwd: repoRoot }).stdout);
  assert.equal(text.repo, 'shared-money');
  assert.equal(hasAck(repoRoot, 'currency rounding', 'where'), false);
  assert.equal(runCli(['where'], { cwd: repoRoot }).code, 2);
});

test('cli ask prints an answer or a hint', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  const r = runCli(['ask', 'consumers', 'of', 'OrderPlaced'], { cwd: repoRoot });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /consumers of event:OrderPlaced \(orders-svc\/order-events\):\n {2}billing-svc \(billing\) @acme\/billing\n {2}notify-svc \(notify\) @acme\/notify\nsnapshot /);
  assert.match(runCli(['ask', 'what is currency'], { cwd: repoRoot }).stdout, /^money: An amount with a currency/);
  assert.match(runCli(['ask', 'who owns orders-svc'], { cwd: repoRoot }).stdout, /^orders-svc is owned by @acme\/orders\n/);
  assert.match(runCli(['ask', 'what does billing depend on'], { cwd: repoRoot }).stdout, /^billing \(billing-svc\) depends on:\n {2}contract orders-svc\/orders-api \[GET \/orders\/\{id\}\]/);
  assert.match(runCli(['ask', 'gibberish'], { cwd: repoRoot }).stdout, /^no answer: supported: /);
  assert.deepEqual(JSON.parse(runCli(['ask', 'gibberish', '--json'], { cwd: repoRoot }).stdout).answer, null);
});

test('cli exits 2 without a config and 1 without a cached snapshot', () => {
  const bare = makeRepo('system-map');
  for (const args of [['impact'], ['where', 'a/b'], ['ask', 'what is x']]) {
    const r = runCli(args, { cwd: bare });
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.stderr, /no \.ontology\/config\.json found/);
  }
  const unsynced = makeRepo('orders-svc');
  writeFileSync(join(unsynced, '.ontology', 'config.json'), JSON.stringify({ mapUrl: join(tmpDir(), 'never-synced.git'), repoId: 'orders-svc' }));
  const r = runCli(['impact'], { cwd: unsynced });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /warning: no map snapshot in the local cache/);
});

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
}

test('a renamed contract file is reported as the old path removed', () => {
  const { repoRoot, ctx } = ordersCtx();
  git(repoRoot, ['mv', ORDERS_SPEC, 'api/openapi2.yaml']);
  const reports = impactForWorkingTree(ctx);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].contractId, 'orders-svc/orders-api');
  assert.equal(reports[0].classification, 'breaking');
  assert.ok(reports[0].changes.some((c) => c.rule === 'removed-operation'));
  assert.deepEqual(repos(reports[0]), ['billing-svc']);
});

test('readFileAtRef tells a missing path from a git failure', () => {
  const repo = makeRepo('orders-svc');
  assert.equal(readFileAtRef(repo, 'HEAD', 'README.md').status, 'ok');
  assert.match(readFileAtRef(repo, 'HEAD', 'README.md').text, /orders-svc/);
  assert.deepEqual(readFileAtRef(repo, 'HEAD', 'nope/missing.yaml'), { status: 'missing' });
  assert.deepEqual(readFileAtRef(repo, 'no-such-ref', 'README.md'), { status: 'error' });
});

test('an unreadable base version is unknown, not additive', () => {
  const { ctx } = ordersCtx();
  const report = impactForFile(ctx, ORDERS_SPEC, { base: 'no-such-ref' });
  assert.equal(report.classification, 'unknown');
  assert.equal(report.error, 'could not read base version');
  assert.deepEqual(repos(report), ['billing-svc']);
});

test('a contract file that is absent at the base is additive', () => {
  const { repoRoot, ctx } = ordersCtx();
  const text = read(repoRoot, ORDERS_SPEC);
  git(repoRoot, ['rm', '-q', ORDERS_SPEC]);
  git(repoRoot, ['commit', '-q', '-m', 'drop spec']);
  write(repoRoot, ORDERS_SPEC, text);
  const report = impactForFile(ctx, ORDERS_SPEC);
  assert.equal(report.classification, 'additive');
  assert.equal(report.error, undefined);
});

test('cli impact warns and exits 1 when the changed files cannot be listed', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  rmSync(join(repoRoot, '.git'), { recursive: true, force: true });
  git(repoRoot, ['init', '-q']);
  const withUntracked = runCli(['impact'], { cwd: repoRoot });
  assert.equal(withUntracked.code, 0, withUntracked.stderr);
  assert.match(withUntracked.stderr, /warning: could not list changed files/);
  assert.match(withUntracked.stdout, /note: could not read base version/);

  rmSync(join(repoRoot, ORDERS_SPEC));
  rmSync(join(repoRoot, 'events'), { recursive: true });
  const r = runCli(['impact'], { cwd: repoRoot });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /warning: could not list changed files/);
  assert.match(r.stdout, /could not determine the working tree changes/);
  assert.ok(!r.stdout.includes('no contract changes'));
  write(repoRoot, ORDERS_SPEC, 'openapi: 3.0.3\npaths: {}\n');
  const byPath = JSON.parse(runCli(['impact', ORDERS_SPEC, '--json'], { cwd: repoRoot }).stdout);
  assert.equal(byPath[0].classification, 'unknown');
  assert.equal(byPath[0].error, 'could not read base version');
});

test('cli where treats dotted identifiers as text and existing files as paths', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  const text = runCli(['where', 'Money.format'], { cwd: repoRoot });
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /home: shared-money src/);
  assert.equal(hasAck(repoRoot, 'Money.format', 'where'), false);

  const file = runCli(['where', 'README.md'], { cwd: repoRoot });
  assert.equal(file.code, 0, file.stderr);
  assert.match(file.stdout, /no canonical home found for README.md/);
  assert.equal(hasAck(repoRoot, 'README.md', 'where'), true);
});

const CURRENCY_RE = /^\s+currency:\r?\n\s+type: string\r?\n/m;

test('a breaking change no consumer uses still lists every consumer under allConsumers', () => {
  const { repoRoot, ctx } = ordersCtx();
  const newText = without(read(repoRoot, ORDERS_SPEC), /^\s+items:\r?\n\s+type: array\r?\n\s+items:\r?\n\s+type: object\r?\n\s+properties:\r?\n\s+sku:\r?\n\s+type: string\r?\n/m)
    .replace('      required:\n        - items\n', '      required:\n        - items\n        - note\n');
  const report = impactForFile(ctx, ORDERS_SPEC, { newText });
  assert.deepEqual(report.consumers, []);
  assert.deepEqual(report.allConsumers, [{ repo: 'billing-svc', service: 'billing', team: '@acme/billing' }]);
  assert.match(formatReport(report), /affected consumers: none\nall consumers:\n {2}billing-svc \(billing\) @acme\/billing/);
});

test('impact reads a pending blocked edit while the file on disk is unchanged', () => {
  const { repoRoot, ctx } = ordersCtx();
  const current = read(repoRoot, ORDERS_SPEC);
  recordPending(repoRoot, ORDERS_SPEC, current, without(current, CURRENCY_RE));

  const report = impactForFile(ctx, ORDERS_SPEC);
  assert.equal(report.proposed, true);
  assert.equal(report.classification, 'breaking');
  assert.deepEqual(repos(report), ['billing-svc']);
  const [tree] = impactForWorkingTree(ctx);
  assert.equal(tree.proposed, true, 'the working tree view includes the untouched file');
  assert.equal(tree.classification, 'breaking');
  assert.match(formatReport(report), /^orders-svc\/orders-api \(http\) policy breaking-needs-consumer-ack\nproposed edit \(blocked\)/);
});

test('a pending edit is dropped once the file changes on disk', () => {
  const { repoRoot, ctx } = ordersCtx();
  const current = read(repoRoot, ORDERS_SPEC);
  recordPending(repoRoot, ORDERS_SPEC, current, without(current, CURRENCY_RE));
  write(repoRoot, ORDERS_SPEC, `${current}# touched\n`);
  const report = impactForFile(ctx, ORDERS_SPEC);
  assert.equal(report.proposed, undefined);
  assert.equal(report.classification, 'neutral');
  assert.equal(readPending(repoRoot, ORDERS_SPEC), null);
  assert.deepEqual(pendingPaths(repoRoot), []);
});

test('a pending edit older than 12 hours is ignored', () => {
  const { repoRoot, ctx } = ordersCtx();
  const current = read(repoRoot, ORDERS_SPEC);
  recordPending(repoRoot, ORDERS_SPEC, current, without(current, CURRENCY_RE), { now: () => Date.now() - 13 * 60 * 60 * 1000 });
  assert.equal(impactForFile(ctx, ORDERS_SPEC).proposed, undefined);
  assert.deepEqual(impactForWorkingTree(ctx), []);
});

test('explicit texts never read a pending edit', () => {
  const { repoRoot, ctx } = ordersCtx();
  const current = read(repoRoot, ORDERS_SPEC);
  recordPending(repoRoot, ORDERS_SPEC, current, without(current, CURRENCY_RE));
  const report = impactForFile(ctx, ORDERS_SPEC, { oldText: current, newText: current });
  assert.equal(report.proposed, undefined);
  assert.equal(report.classification, 'neutral');
});

test('every --json query reports the snapshot: a field on object payloads, a stderr line for impact and where', () => {
  const fetchErrors = [{ repo: 'notify-svc', error: 'HTTP 404', at: '2026-01-01T00:00:00.000Z' }];
  const { repoRoot } = makeSyncedRepo('billing-svc', { snapshot: buildFixtureSnapshot({ generatedAt: '2026-01-01T00:00:00.000Z', fetchErrors }) });
  const check = (snapshot) => {
    assert.deepEqual(Object.keys(snapshot).sort(), ['ageDays', 'commit', 'fetchErrors', 'stale']);
    assert.match(snapshot.commit, /^[0-9a-f]{40}$/);
    assert.ok(snapshot.ageDays > 7);
    assert.equal(snapshot.stale, true);
    assert.equal(snapshot.fetchErrors, 1);
  };
  const stderrSnapshot = (r) => JSON.parse(r.stderr.trim().split('\n').pop()).snapshot;

  const ask = runCli(['ask', 'who consumes orders-svc/orders-api', '--json'], { cwd: repoRoot });
  check(JSON.parse(ask.stdout).snapshot);
  const plan = runCli(['plan', '--json'], { cwd: repoRoot });
  check(JSON.parse(plan.stdout).snapshot);
  const where = runCli(['where', 'src/money/x.ts', '--json'], { cwd: repoRoot });
  assert.equal(JSON.parse(where.stdout).repo, 'shared-money');
  check(stderrSnapshot(where));
  const impact = runCli(['impact', '--json'], { cwd: repoRoot });
  assert.deepEqual(JSON.parse(impact.stdout), []);
  check(stderrSnapshot(impact));
});
