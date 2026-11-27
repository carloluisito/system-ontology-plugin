import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadContext } from '../lib/cache.mjs';
import { impactForFile } from '../lib/impact.mjs';
import { buildPlan, executeStep, findLocalRepo, planForWorkingTree, planHash } from '../lib/plan.mjs';
import { where } from '../lib/where.mjs';
import { buildFixtureSnapshot, makeRepo, makeSyncedRepo, runCli, tmpDir } from './helpers.mjs';

const SPEC = 'api/openapi.yaml';
const read = (repoRoot, rel) => readFileSync(join(repoRoot, rel), 'utf8');
const sh = (cwd, args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const noRoots = () => [tmpDir('so-empty-')];

function withoutCurrency(repoRoot) {
  const text = read(repoRoot, SPEC);
  const next = text.replace(/^\s+currency:\r?\n\s+type: string\r?\n/m, '');
  assert.notEqual(next, text, 'fixture edit did not apply');
  return next;
}

function ordersCtx(options) {
  const { repoRoot } = makeSyncedRepo('orders-svc', options);
  return { repoRoot, ctx: loadContext(repoRoot) };
}

function breakingReport(ctx, repoRoot) {
  return impactForFile(ctx, SPEC, { newText: withoutCurrency(repoRoot) });
}

function sibling(parent, fixture) {
  const dir = makeRepo(fixture);
  const target = join(parent, fixture);
  renameSync(dir, target);
  return target;
}

test('breaking orders-api change plans compatible path', () => {
  const { repoRoot, ctx } = ordersCtx();
  const plan = buildPlan(ctx, { reports: [breakingReport(ctx, repoRoot)], searchRoots: noRoots() });
  assert.equal(plan.compatiblePath, true);
  assert.deepEqual(plan.steps.map((s) => [s.n, s.repo, s.role, s.dependsOn]), [
    [1, 'orders-svc', 'publisher', []],
    [2, 'billing-svc', 'consumer', [1]],
    [3, 'orders-svc', 'publisher', [2]],
  ]);
  const el = '`schema:Order.currency`';
  assert.equal(plan.steps[0].action, `add new ${el} alongside the old one in orders-svc (compatible path)`);
  assert.equal(plan.steps[1].action, `migrate billing-svc off ${el}`);
  assert.equal(plan.steps[2].action, `remove old ${el} from orders-svc`);
  assert.deepEqual(plan.steps[0].files, [SPEC]);
  assert.deepEqual(plan.steps[1].files, []);
  assert.equal(plan.steps[1].team.handle, '@acme/billing');
  assert.equal(plan.steps[0].team.handle, '@acme/orders');
  assert.ok(plan.steps.every((s) => s.contract === 'orders-svc/orders-api'));
});

test('consumer files come from tracked files in a local clone, capped, skipping binary and large files', () => {
  const { repoRoot, ctx } = ordersCtx();
  const parent = tmpDir('so-parent-');
  const billing = sibling(parent, 'billing-svc');
  mkdirSync(join(billing, 'src'));
  for (let i = 0; i < 25; i++) writeFileSync(join(billing, 'src', `f${String(i).padStart(2, '0')}.txt`), 'price currency here\n');
  writeFileSync(join(billing, 'aaa-binary.dat'), Buffer.concat([Buffer.from('currency'), Buffer.from([0, 1, 2])]));
  writeFileSync(join(billing, 'aab-big.txt'), `currency ${'x'.repeat(1024 * 1024 + 10)}`);
  writeFileSync(join(billing, 'aac-substring.txt'), 'currencyCode and mycurrency\n');
  sh(billing, ['add', '-A']);
  sh(billing, ['commit', '-q', '-m', 'files']);

  const plan = buildPlan(ctx, { reports: [breakingReport(ctx, repoRoot)], searchRoots: [parent] });
  const { files } = plan.steps.find((s) => s.role === 'consumer');
  assert.equal(files.length, 20);
  assert.ok(files.every((f) => /^(src\/f\d\d\.txt|proto\/invoice\.proto)$/.test(f)), files.join());
  assert.ok(files.includes('proto/invoice.proto'));
  assert.deepEqual(files, [...files].sort());
});

test('additive change plans publisher only', () => {
  const { ctx } = ordersCtx();
  const report = {
    contractId: 'orders-svc/orders-api', kind: 'http', policy: 'breaking-needs-consumer-ack', classification: 'additive',
    changes: [{ element: 'POST /orders/{id}/cancel', change: 'additive', rule: 'added-operation', detail: 'added', affects: ['POST /orders/{id}/cancel'] }],
    consumers: [], sources: [SPEC], snapshot: {},
  };
  const plan = buildPlan(ctx, { reports: [report], searchRoots: noRoots() });
  assert.equal(plan.compatiblePath, false);
  assert.equal(plan.steps.length, 1);
  assert.deepEqual(
    { n: plan.steps[0].n, repo: plan.steps[0].repo, role: plan.steps[0].role, dependsOn: plan.steps[0].dependsOn, files: plan.steps[0].files },
    { n: 1, repo: 'orders-svc', role: 'publisher', dependsOn: [], files: [SPEC] },
  );
  assert.match(plan.steps[0].action, /`POST \/orders\/\{id\}\/cancel`/);
});

test('money change plans shared-money first', () => {
  const { ctx } = ordersCtx();
  const home = where(ctx, 'src/money/fmt.ts', { asPath: true });
  assert.equal(home.repo, 'shared-money');
  const report = {
    contractId: 'orders-svc/orders-api', kind: 'http', policy: 'x', classification: 'additive',
    changes: [{ element: 'GET /orders/{id}/total', change: 'additive', rule: 'added-operation', detail: '', affects: [] }],
    consumers: [], sources: [SPEC], snapshot: {},
  };
  const plan = buildPlan(ctx, { reports: [report], where: [home, { ...home, path: 'src/other/' }], searchRoots: noRoots() });
  assert.deepEqual(plan.steps.map((s) => [s.n, s.repo, s.role, s.dependsOn]), [
    [1, 'shared-money', 'canonical', []],
    [2, 'orders-svc', 'publisher', [1]],
  ]);
  assert.equal(plan.steps[0].team.handle, '@acme/platform');
  assert.deepEqual(plan.steps[0].files, ['src/', 'src/other/']);
  assert.match(plan.steps[0].action, /canonical home shared-money/);
  assert.equal(plan.compatiblePath, false);
});

test('canonical step is dropped when its repo is already the publisher', () => {
  const { ctx } = ordersCtx();
  const report = { contractId: 'orders-svc/orders-api', kind: 'http', classification: 'neutral', changes: [], consumers: [], sources: [SPEC] };
  const plan = buildPlan(ctx, { reports: [report], where: [{ repo: 'orders-svc', path: 'x/', reason: 'r' }], searchRoots: noRoots() });
  assert.deepEqual(plan.steps.map((s) => s.role), ['publisher']);
  assert.match(plan.steps[0].action, /neutral edit/);
});

test('unknown classification is treated as breaking and names the contract', () => {
  const { ctx } = ordersCtx();
  const report = { contractId: 'orders-svc/orders-api', kind: 'http', classification: 'unknown', changes: [], consumers: [{ repo: 'billing-svc', service: 'billing', team: '@acme/billing' }], sources: [SPEC] };
  const plan = buildPlan(ctx, { reports: [report], searchRoots: noRoots() });
  assert.equal(plan.compatiblePath, true);
  assert.equal(plan.steps.length, 3);
  assert.match(plan.steps[0].action, /`orders-svc\/orders-api`/);
});

test('breaking change without consumers removes old after adding new', () => {
  const { ctx } = ordersCtx();
  const report = { contractId: 'orders-svc/orders-api', kind: 'http', classification: 'breaking', changes: [{ element: 'GET /orders/{id}', change: 'breaking', rule: 'removed-operation', detail: '', affects: [] }], consumers: [], sources: [SPEC] };
  const plan = buildPlan(ctx, { reports: [report], searchRoots: noRoots() });
  assert.deepEqual(plan.steps.map((s) => [s.n, s.role, s.dependsOn]), [[1, 'publisher', []], [2, 'publisher', [1]]]);
});

test('multiple contracts and consumers order by id and removals follow all migrations', () => {
  const { ctx } = ordersCtx();
  const consumers = [{ repo: 'notify-svc', team: null }, { repo: 'billing-svc', service: 'billing', team: '@acme/billing' }, { repo: 'billing-svc', service: 'other', team: null }];
  const mk = (contractId, element) => ({ contractId, kind: 'event', classification: 'breaking', changes: [{ element, change: 'breaking', rule: 'x', detail: '', affects: [element] }], consumers, sources: [`${element}.json`] });
  const reports = [mk('orders-svc/order-events', 'event:OrderPlaced'), mk('orders-svc/orders-api', 'GET /orders/{id}')];
  const plan = buildPlan(ctx, { reports, searchRoots: noRoots() });
  assert.deepEqual(plan.steps.map((s) => [s.n, s.role, s.repo, s.contract, s.dependsOn]), [
    [1, 'publisher', 'orders-svc', 'orders-svc/order-events', []],
    [2, 'publisher', 'orders-svc', 'orders-svc/orders-api', []],
    [3, 'consumer', 'billing-svc', 'orders-svc/order-events', [1]],
    [4, 'consumer', 'notify-svc', 'orders-svc/order-events', [1]],
    [5, 'consumer', 'billing-svc', 'orders-svc/orders-api', [2]],
    [6, 'consumer', 'notify-svc', 'orders-svc/orders-api', [2]],
    [7, 'publisher', 'orders-svc', 'orders-svc/order-events', [3, 4]],
    [8, 'publisher', 'orders-svc', 'orders-svc/orders-api', [5, 6]],
  ]);
});

test('plans are deterministic regardless of input order', () => {
  const { repoRoot, ctx } = ordersCtx();
  const a = breakingReport(ctx, repoRoot);
  const b = { ...a, contractId: 'orders-svc/order-events', consumers: [...a.consumers].reverse() };
  const roots = noRoots();
  const one = buildPlan(ctx, { reports: [a, b], searchRoots: roots });
  const two = buildPlan(ctx, { reports: [b, a], searchRoots: roots });
  assert.deepEqual(one, two);
  assert.equal(planHash(one), planHash(two));
  assert.match(planHash(one), /^[0-9a-f]{8}$/);
});

test('an empty or snapshotless input plans nothing', () => {
  const { ctx } = ordersCtx();
  assert.deepEqual(buildPlan(ctx, {}), { steps: [], compatiblePath: false });
  assert.deepEqual(buildPlan({ snapshot: null }, { reports: [{}] }), { steps: [], compatiblePath: false });
});

test('findLocalRepo finds sibling', () => {
  const parent = tmpDir('so-parent-');
  const billing = sibling(parent, 'billing-svc');
  sibling(parent, 'notify-svc');
  assert.equal(findLocalRepo('billing-svc', { searchRoots: [parent] }), billing);
  assert.equal(findLocalRepo('shared-money', { searchRoots: [parent] }), null);
  assert.equal(findLocalRepo('billing-svc', { searchRoots: [join(parent, 'missing')] }), null);
  assert.equal(findLocalRepo('billing-svc', { searchRoots: [join(parent, 'missing'), parent] }), billing);
});

test('findLocalRepo looks one level deep only', () => {
  const root = tmpDir('so-root-');
  const nested = join(root, 'group');
  mkdirSync(nested);
  sibling(nested, 'billing-svc');
  assert.equal(findLocalRepo('billing-svc', { searchRoots: [root] }), null);
  assert.ok(findLocalRepo('billing-svc', { searchRoots: [nested] }));
});

test('executeStep branch creates branch in sibling, refuses dirty tree', async () => {
  const { repoRoot, ctx } = ordersCtx();
  const parent = tmpDir('so-parent-');
  const billing = sibling(parent, 'billing-svc');
  const plan = buildPlan(ctx, { reports: [breakingReport(ctx, repoRoot)], searchRoots: [parent] });
  const before = sh(billing, ['rev-parse', 'HEAD']);

  writeFileSync(join(billing, 'scratch.txt'), 'wip');
  const dirty = await executeStep(ctx, plan, 2, { mode: 'branch', searchRoots: [parent] });
  assert.equal(dirty.ok, false);
  assert.match(dirty.detail, /uncommitted changes/);
  assert.equal(sh(billing, ['branch', '--list', 'ontology/*']), '');
  rmSync(join(billing, 'scratch.txt'));

  const made = await executeStep(ctx, plan, 2, { mode: 'branch', searchRoots: [parent] });
  assert.equal(made.ok, true);
  const branch = sh(billing, ['branch', '--show-current']);
  assert.match(branch, /^ontology\/orders-svc-orders-api-[0-9a-f]{8}-s2$/);
  assert.ok(made.detail.includes(branch));
  assert.ok(made.detail.includes(billing));
  assert.equal(sh(billing, ['rev-parse', 'HEAD']), before);

  const again = await executeStep(ctx, plan, 2, { mode: 'branch', searchRoots: [parent] });
  assert.equal(again.ok, false);
  assert.match(again.detail, /already exists/);
});

test('executeStep branch refuses a repo that is not cloned and an unknown step or mode', async () => {
  const { repoRoot, ctx } = ordersCtx();
  const plan = buildPlan(ctx, { reports: [breakingReport(ctx, repoRoot)], searchRoots: noRoots() });
  const missing = await executeStep(ctx, plan, 2, { mode: 'branch', searchRoots: noRoots() });
  assert.equal(missing.ok, false);
  assert.match(missing.detail, /not cloned/);
  assert.match((await executeStep(ctx, plan, 9, { mode: 'branch' })).detail, /no step 9/);
  assert.equal((await executeStep(ctx, plan, 1, { mode: 'push' })).ok, false);
});

test('executeStep branch on the current repo refuses its dirty working tree', async () => {
  const { repoRoot, ctx } = ordersCtx();
  const plan = buildPlan(ctx, { reports: [breakingReport(ctx, repoRoot)], searchRoots: noRoots() });
  writeFileSync(join(repoRoot, SPEC), withoutCurrency(repoRoot));
  const r = await executeStep(ctx, plan, 1, { mode: 'branch', searchRoots: noRoots() });
  assert.equal(r.ok, false);
  assert.match(r.detail, /uncommitted changes/);
});

test('issue mode on github calls gh with expected args', async () => {
  const { repoRoot, ctx } = ordersCtx();
  const plan = buildPlan(ctx, { reports: [breakingReport(ctx, repoRoot)], searchRoots: noRoots() });
  const calls = [];
  const execImpl = (cmd, args) => {
    calls.push([cmd, args]);
    return { code: 0, stdout: 'https://github.com/acme/billing-svc/issues/7\n', stderr: '' };
  };
  const r = await executeStep(ctx, plan, 2, { mode: 'issue', execImpl });
  assert.deepEqual(r, { ok: true, detail: 'created issue https://github.com/acme/billing-svc/issues/7' });
  assert.equal(calls.length, 1);
  const [cmd, args] = calls[0];
  assert.equal(cmd, 'gh');
  assert.deepEqual(args.slice(0, 6), ['issue', 'create', '--repo', 'acme/billing-svc', '--title', `system-ontology: ${plan.steps[1].action}`]);
  assert.equal(args[6], '--body');
  const body = args[7];
  assert.ok(body.includes(plan.steps[1].action));
  for (const s of plan.steps) assert.ok(body.includes(s.action), `body lists step ${s.n}`);
  assert.match(body, /Owning team: @acme\/billing/);
  assert.ok(body.includes(ctx.mapCommit));
});

test('issue mode surfaces a failing gh', async () => {
  const { repoRoot, ctx } = ordersCtx();
  const plan = buildPlan(ctx, { reports: [breakingReport(ctx, repoRoot)], searchRoots: noRoots() });
  const r = await executeStep(ctx, plan, 2, { mode: 'issue', execImpl: () => ({ code: 1, stdout: '', stderr: 'auth required\n' }) });
  assert.deepEqual(r, { ok: false, detail: 'auth required' });
});

test('issue on plain git returns unavailable', async () => {
  const snapshot = buildFixtureSnapshot({
    generatedAt: new Date().toISOString(),
    repoHosts: {},
    manifests: (m) => { m['billing-svc'].repo.url = 'https://git.internal.example/acme/billing-svc.git'; },
  });
  const { repoRoot, ctx } = ordersCtx({ snapshot });
  const plan = buildPlan(ctx, { reports: [breakingReport(ctx, repoRoot)], searchRoots: noRoots() });
  let called = false;
  const r = await executeStep(ctx, plan, 2, { mode: 'issue', execImpl: () => { called = true; return { code: 0, stdout: '', stderr: '' }; } });
  assert.deepEqual(r, { ok: false, detail: 'issue drafting unavailable on plain git' });
  assert.equal(called, false);
});

test('issue mode infers gitlab from the url host', async () => {
  const snapshot = buildFixtureSnapshot({
    generatedAt: new Date().toISOString(),
    repoHosts: {},
    manifests: (m) => { m['billing-svc'].repo.url = 'https://gitlab.com/acme/sub/billing-svc.git'; },
  });
  const { repoRoot, ctx } = ordersCtx({ snapshot });
  const plan = buildPlan(ctx, { reports: [breakingReport(ctx, repoRoot)], searchRoots: noRoots() });
  const calls = [];
  const r = await executeStep(ctx, plan, 2, { mode: 'issue', execImpl: (cmd, args) => { calls.push([cmd, args]); return { code: 0, stdout: 'https://gitlab.com/x/1\n', stderr: '' }; } });
  assert.equal(r.ok, true);
  assert.equal(calls[0][0], 'glab');
  assert.deepEqual(calls[0][1].slice(0, 3), ['issue', 'create', '-R']);
  assert.equal(calls[0][1][3], 'acme/sub/billing-svc');
});

test('planForWorkingTree combines contract impact with canonical-home matches', () => {
  const { repoRoot, ctx } = ordersCtx();
  assert.deepEqual(planForWorkingTree(ctx), { steps: [], compatiblePath: false });
  writeFileSync(join(repoRoot, SPEC), withoutCurrency(repoRoot));
  mkdirSync(join(repoRoot, 'src', 'money'), { recursive: true });
  writeFileSync(join(repoRoot, 'src', 'money', 'fmt.ts'), 'export {}');
  const plan = planForWorkingTree(ctx, { searchRoots: noRoots() });
  assert.deepEqual(plan.steps.map((s) => s.role), ['canonical', 'publisher', 'consumer', 'publisher']);
  assert.equal(plan.steps[0].repo, 'shared-money');
});

test('cli plan prints numbered steps and --json prints the plan', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  const parent = tmpDir('so-parent-');
  const args = ['--search', parent];
  assert.match(runCli(['plan', ...args], { cwd: repoRoot }).stdout, /no steps/);
  writeFileSync(join(repoRoot, SPEC), withoutCurrency(repoRoot));

  const human = runCli(['plan', ...args], { cwd: repoRoot });
  assert.equal(human.code, 0);
  assert.match(human.stdout, /compatible path/);
  assert.match(human.stdout, /^2\. billing-svc \[consumer\] team @acme\/billing depends-on 1$/m);
  assert.match(human.stdout, /^3\. orders-svc \[publisher\] team @acme\/orders depends-on 2$/m);
  assert.match(human.stdout, /snapshot [0-9a-f]{7}/);

  const json = JSON.parse(runCli(['plan', '--json', '--search', parent], { cwd: repoRoot }).stdout);
  assert.equal(json.compatiblePath, true);
  assert.equal(json.steps.length, 3);
  assert.deepEqual(Object.keys(json.steps[0]), ['action', 'contract', 'dependsOn', 'files', 'n', 'repo', 'role', 'team']);
});

test('cli plan-exec validates its input and runs a step', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  const parent = tmpDir('so-parent-');
  const billing = sibling(parent, 'billing-svc');
  writeFileSync(join(repoRoot, SPEC), withoutCurrency(repoRoot));
  const opts = { cwd: repoRoot };

  assert.equal(runCli(['plan-exec', '--mode', 'branch'], opts).code, 2);
  assert.equal(runCli(['plan-exec', 'x', '--mode', 'branch'], opts).code, 2);
  assert.equal(runCli(['plan-exec', '2'], opts).code, 2);
  assert.equal(runCli(['plan-exec', '2', '--mode', 'push'], opts).code, 2);
  const missing = runCli(['plan-exec', '9', '--mode', 'branch', '--search', parent], opts);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /no step 9/);
  assert.equal(sh(billing, ['branch', '--list', 'ontology/*']), '');

  const ok = runCli(['plan-exec', '2', '--mode', 'branch', '--search', parent, '--json'], opts);
  assert.equal(ok.code, 0, ok.stderr);
  const out = JSON.parse(ok.stdout);
  assert.deepEqual([out.n, out.mode, out.ok], [2, 'branch', true]);
  assert.match(sh(billing, ['branch', '--show-current']), /^ontology\/orders-svc-orders-api-[0-9a-f]{8}-s2$/);

  const refused = runCli(['plan-exec', '2', '--mode', 'branch', '--search', parent], opts);
  assert.equal(refused.code, 1);
  assert.match(refused.stdout, /already exists/);
  assert.match(refused.stdout, /^note: branches start from the clone's current HEAD; steps in the current repository need a clean tree \(commit or stash first\)$/m);
  assert.doesNotMatch(ok.stdout, /note:/);
});

test('issue mode uses the host declared in the snapshot for self-hosted urls', async () => {
  const ghe = 'https://ghe.corp.example/acme/billing-svc.git';
  const snapshot = buildFixtureSnapshot({
    generatedAt: new Date().toISOString(),
    repoHosts: { 'billing-svc': { host: 'github', url: ghe } },
    manifests: (m) => { m['billing-svc'].repo.url = ghe; },
  });
  const { repoRoot, ctx } = ordersCtx({ snapshot });
  const plan = buildPlan(ctx, { reports: [breakingReport(ctx, repoRoot)], searchRoots: noRoots() });
  const calls = [];
  const execImpl = (cmd, args) => { calls.push([cmd, args]); return { code: 0, stdout: 'https://ghe.corp.example/acme/billing-svc/issues/1\n', stderr: '' }; };
  assert.equal((await executeStep(ctx, plan, 2, { mode: 'issue', execImpl })).ok, true);
  assert.equal(calls[0][0], 'gh');
  assert.equal(calls[0][1][3], 'acme/billing-svc');

  const declaredGit = buildFixtureSnapshot({ generatedAt: new Date().toISOString(), repoHosts: { 'billing-svc': { host: 'git', url: 'https://gitlab.com/acme/billing-svc.git' } } });
  const other = ordersCtx({ snapshot: declaredGit });
  const plan2 = buildPlan(other.ctx, { reports: [breakingReport(other.ctx, other.repoRoot)], searchRoots: noRoots() });
  assert.equal((await executeStep(other.ctx, plan2, 2, { mode: 'issue', execImpl })).detail, 'issue drafting unavailable on plain git');
  assert.equal(calls.length, 1);
});

test('consumer files match HTTP path tokens inside prefixed urls and keep word boundaries for names', () => {
  const { ctx } = ordersCtx();
  const parent = tmpDir('so-parent-');
  const billing = sibling(parent, 'billing-svc');
  mkdirSync(join(billing, 'src'));
  writeFileSync(join(billing, 'src', 'client.js'), 'fetch("/api/orders/{id}");\n');
  writeFileSync(join(billing, 'src', 'other.js'), 'fetch("/api/orders/{identifier}");\n');
  sh(billing, ['add', '-A']);
  sh(billing, ['commit', '-q', '-m', 'client']);
  const report = {
    contractId: 'orders-svc/orders-api', kind: 'http', classification: 'breaking',
    changes: [{ element: 'GET /orders/{id}', change: 'breaking', rule: 'removed-operation', detail: '', affects: [] }],
    consumers: [{ repo: 'billing-svc', service: 'billing', team: null }], sources: [SPEC],
  };
  const plan = buildPlan(ctx, { reports: [report], searchRoots: [parent] });
  const { files } = plan.steps.find((s) => s.role === 'consumer');
  assert.ok(files.includes('src/client.js'));
  assert.ok(!files.includes('src/other.js'));
});

test('branch hash ignores clone contents and team data', () => {
  const { repoRoot, ctx } = ordersCtx();
  const report = breakingReport(ctx, repoRoot);
  const parent = tmpDir('so-parent-');
  const billing = sibling(parent, 'billing-svc');
  const bare = buildPlan(ctx, { reports: [report], searchRoots: noRoots() });
  writeFileSync(join(billing, 'client.txt'), 'currency');
  sh(billing, ['add', '-A']);
  sh(billing, ['commit', '-q', '-m', 'migrate']);
  const withFiles = buildPlan(ctx, { reports: [report], searchRoots: [parent] });
  assert.ok(withFiles.steps[1].files.includes('client.txt'));
  assert.notDeepEqual(bare, withFiles);
  assert.equal(planHash(bare), planHash(withFiles));
  const renamed = { ...withFiles, steps: withFiles.steps.map((s) => ({ ...s, action: `${s.action}!` })) };
  assert.notEqual(planHash(renamed), planHash(withFiles));
});
