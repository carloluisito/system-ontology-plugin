import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadContext } from '../lib/cache.mjs';
import { ciCheck } from '../lib/ci.mjs';
import { run } from '../lib/cli.mjs';
import { git } from '../lib/git.mjs';
import { HostUnsupportedError } from '../lib/hosts/index.mjs';
import { parseYaml } from '../lib/yaml.mjs';
import { buildFixtureSnapshot, makeSyncedRepo, pluginRoot, runCli, tmpDir } from './helpers.mjs';

const SPEC = 'api/openapi.yaml';
const CONTRACT = 'orders-svc/orders-api';
const ACKS_UNSUPPORTED = "approval and label acks are unavailable on plain git; host this repo on GitHub or GitLab, or set the contract's policy to free";
const read = (root, rel) => readFileSync(join(root, rel), 'utf8');
const sh = (root, args) => {
  const r = git(args, { cwd: root });
  assert.ok(r.ok, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

const removeCurrency = (t) => t.replace(/^\s+currency:\r?\n\s+type: string\r?\n/m, '');
const addOperation = (t) =>
  t.replace('  /orders:\n', "  /orders/{id}/cancel:\n    post:\n      operationId: cancelOrder\n      responses:\n        '204':\n          description: Cancelled\n  /orders:\n");

// The edit is committed together with a regenerated manifest, as a well-behaved PR would.
function scenario({ edit = removeCurrency, snapshot, regenerate = true, mutate } = {}) {
  const { repoRoot } = makeSyncedRepo('orders-svc', { snapshot });
  const base = sh(repoRoot, ['rev-parse', 'HEAD']);
  if (mutate) mutate(repoRoot);
  else {
    const next = edit(read(repoRoot, SPEC));
    assert.notEqual(next, read(repoRoot, SPEC), 'fixture edit did not apply');
    writeFileSync(join(repoRoot, SPEC), next);
  }
  if (regenerate) assert.equal(runCli(['extract', '--write'], { cwd: repoRoot }).code, 0);
  sh(repoRoot, ['add', '-A']);
  sh(repoRoot, ['commit', '-q', '-m', 'change']);
  const head = sh(repoRoot, ['rev-parse', 'HEAD']);
  return { repoRoot, base, head, ctx: loadContext(repoRoot) };
}

const prEntry = { id: 'orders-svc', host: 'github', url: 'https://github.com/acme/orders-svc.git' };
const pr = { repo: prEntry, number: 7 };

function fakeHost(o = {}) {
  const calls = [];
  return {
    name: o.name ?? 'github',
    calls,
    async approvals(arg, opts) {
      calls.push(['approvals', arg, opts]);
      if (o.approvalsError) throw o.approvalsError;
      return o.approvals ?? [];
    },
    async teamMembers(team, opts) {
      calls.push(['teamMembers', team.handle, opts]);
      return o.members?.[team.handle] ?? team.members ?? [];
    },
    async prLabelsAndBody(arg, opts) {
      calls.push(['prLabelsAndBody', arg, opts]);
      if (o.labelsError) throw o.labelsError;
      return { labels: o.labels ?? [], body: o.body ?? '', author: o.author ?? null };
    },
  };
}

const withPolicy = (policy) => buildFixtureSnapshot({ generatedAt: new Date().toISOString(), rules: { policies: [{ contract: CONTRACT, policy }] } });
const only = (r) => {
  assert.equal(r.results.length, 1, JSON.stringify(r.results));
  return r.results[0];
};

test('needs-consumer-ack fails without billing approval and lists @acme/billing', async () => {
  const { ctx, base, head } = scenario();
  const r = await ciCheck(ctx, { base, head, host: fakeHost({ approvals: ['olivia'] }), pr });
  assert.equal(r.ok, false);
  const row = only(r);
  assert.equal(row.contractId, CONTRACT);
  assert.equal(row.classification, 'breaking');
  assert.equal(row.policy, 'breaking-needs-consumer-ack');
  assert.equal(row.status, 'fail');
  assert.match(row.reason, /@acme\/billing/);
  assert.deepEqual(Object.keys(row).sort(), ['classification', 'contractId', 'policy', 'reason', 'status']);
});

test('needs-consumer-ack passes with a billing member approval, matched case-insensitively', async () => {
  const { ctx, base, head } = scenario();
  const host = fakeHost({ approvals: ['Bob'] });
  const r = await ciCheck(ctx, { base, head, host, pr });
  assert.equal(r.ok, true, JSON.stringify(r.results));
  assert.equal(only(r).status, 'pass');
  const members = host.calls.find((c) => c[0] === 'teamMembers');
  assert.equal(members[2].repo, prEntry);
});

test('the PR author own approval never counts', async () => {
  const { ctx, base, head } = scenario();
  const r = await ciCheck(ctx, { base, head, host: fakeHost({ approvals: ['bob'], author: 'Bob' }), pr });
  assert.equal(r.ok, false);
  assert.match(only(r).reason, /@acme\/billing/);
});

test('hostOpts reach every host call', async () => {
  const { ctx, base, head } = scenario();
  const host = fakeHost({ approvals: ['bob'] });
  await ciCheck(ctx, { base, head, host, pr, hostOpts: { token: 't' } });
  assert.ok(host.calls.length >= 3);
  for (const [, , opts] of host.calls) assert.equal(opts.token, 't');
});

test('ack-by-anyone passes with the ontology-ack label', async () => {
  const { ctx, base, head } = scenario({ snapshot: withPolicy('ack-by-anyone') });
  const r = await ciCheck(ctx, { base, head, host: fakeHost({ labels: ['x', 'Ontology-Ack'] }), pr });
  assert.equal(r.ok, true, JSON.stringify(r.results));
});

test('ack-by-anyone passes with an ontology-ack body line naming the contract', async () => {
  const { ctx, base, head } = scenario({ snapshot: withPolicy('ack-by-anyone') });
  const body = `Removes currency.\r\n\r\nontology-ack: ${CONTRACT}\r\n`;
  const r = await ciCheck(ctx, { base, head, host: fakeHost({ body }), pr });
  assert.equal(r.ok, true, JSON.stringify(r.results));
});

test('ack-by-anyone fails when the body names another contract', async () => {
  const { ctx, base, head } = scenario({ snapshot: withPolicy('ack-by-anyone') });
  const body = 'ontology-ack: orders-svc/other\nsee ontology-ack: orders-svc/orders-api-v2';
  const r = await ciCheck(ctx, { base, head, host: fakeHost({ body }), pr });
  assert.equal(r.ok, false);
  assert.match(only(r).reason, /ontology-ack/);
});

test('breaking-forbidden fails even with approvals and labels', async () => {
  const { ctx, base, head } = scenario({ snapshot: withPolicy('breaking-forbidden') });
  const r = await ciCheck(ctx, { base, head, host: fakeHost({ approvals: ['bob'], labels: ['ontology-ack'] }), pr });
  assert.equal(r.ok, false);
  assert.match(only(r).reason, /forbidden/);
});

test('free policy passes without consulting the host', async () => {
  const { ctx, base, head } = scenario({ snapshot: withPolicy('free') });
  const host = fakeHost();
  const r = await ciCheck(ctx, { base, head, host, pr: null });
  assert.equal(r.ok, true);
  assert.equal(host.calls.length, 0);
});

test('an additive change passes without consulting the host', async () => {
  const { ctx, base, head } = scenario({ edit: addOperation });
  const host = fakeHost();
  const r = await ciCheck(ctx, { base, head, host, pr: null });
  assert.equal(r.ok, true, JSON.stringify(r.results));
  assert.equal(only(r).classification, 'additive');
  assert.equal(host.calls.length, 0);
});

test('a change to a file that is not a contract source yields no results', async () => {
  const { ctx, base, head } = scenario({ mutate: (root) => writeFileSync(join(root, 'NOTES.md'), 'hello\n'), regenerate: false });
  const r = await ciCheck(ctx, { base, head, host: fakeHost(), pr: null });
  assert.deepEqual(r, { ok: true, results: [] });
});

test('manifest drift fails before any diff or host call', async () => {
  const { ctx, base, head } = scenario({ edit: addOperation, regenerate: false });
  const host = fakeHost({ approvals: ['bob'] });
  const r = await ciCheck(ctx, { base, head, host, pr });
  assert.equal(r.ok, false);
  const row = only(r);
  assert.equal(row.contractId, 'manifest');
  assert.equal(row.status, 'fail');
  assert.match(row.reason, /drift/);
  assert.equal(host.calls.length, 0);
});

test('a host error fails closed with the error message', async () => {
  const { ctx, base, head } = scenario();
  const r = await ciCheck(ctx, { base, head, host: fakeHost({ approvalsError: new Error('GET reviews failed: HTTP 503') }), pr });
  assert.equal(r.ok, false);
  assert.match(only(r).reason, /503/);

  const label = scenario({ snapshot: withPolicy('ack-by-anyone') });
  const r2 = await ciCheck(label.ctx, { base: label.base, head: label.head, host: fakeHost({ labelsError: new Error('boom') }), pr });
  assert.equal(r2.ok, false);
  assert.match(only(r2).reason, /boom/);
});

test('plain git with needs-consumer-ack fails with an explanation', async () => {
  const { ctx, base, head } = scenario();
  const unsupported = new HostUnsupportedError('approvals unavailable on plain git');
  const host = fakeHost({ name: 'git', approvalsError: unsupported, labelsError: unsupported });
  const r = await ciCheck(ctx, { base, head, host, pr });
  assert.equal(r.ok, false);
  assert.equal(only(r).reason, ACKS_UNSUPPORTED);

  const noPr = await ciCheck(ctx, { base, head, host, pr: null });
  assert.equal(only(noPr).reason, ACKS_UNSUPPORTED);
});

test('no pull request context fails when an approval or label check is needed', async () => {
  const { ctx, base, head } = scenario();
  const r = await ciCheck(ctx, { base, head, host: fakeHost(), pr: null });
  assert.equal(r.ok, false);
  assert.equal(only(r).reason, 'no pull request context');
});

// A manual entry is exempt from the drift check, so an unparseable source reaches the diff as 'unknown'.
test('an unknown classification counts as breaking', async () => {
  const snapshot = buildFixtureSnapshot({
    generatedAt: new Date().toISOString(),
    manifests: (m) => m['billing-svc'].consumes.push({ contract: 'orders-svc/legacy', service: 'billing', source: 'manual' }),
  });
  const { repoRoot } = makeSyncedRepo('orders-svc', { snapshot });
  const manifestPath = join(repoRoot, '.ontology', 'manifest.json');
  const manifest = JSON.parse(read(repoRoot, '.ontology/manifest.json'));
  manifest.publishes.push({ id: 'orders-svc/legacy', kind: 'http', service: 'orders', source: 'manual', sources: ['api/legacy.yaml'], elements: ['GET /legacy'] });
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}
`);
  writeFileSync(join(repoRoot, 'api', 'legacy.yaml'), ['openapi: 3.0.0', "info: {title: t, version: '1'}", 'paths:', '  /legacy:', '    get:', '      responses:', "        '200':", '          description: ok', ''].join('\n'));
  sh(repoRoot, ['add', '-A']);
  sh(repoRoot, ['commit', '-q', '-m', 'add legacy']);
  const base = sh(repoRoot, ['rev-parse', 'HEAD']);
  writeFileSync(join(repoRoot, 'api', 'legacy.yaml'), 'paths: [unclosed');
  sh(repoRoot, ['commit', '-q', '-am', 'break legacy']);
  const head = sh(repoRoot, ['rev-parse', 'HEAD']);

  const r = await ciCheck(loadContext(repoRoot), { base, head, host: fakeHost({ approvals: [] }), pr });
  assert.equal(r.ok, false, JSON.stringify(r));
  const row = only(r);
  assert.equal(row.contractId, 'orders-svc/legacy');
  assert.equal(row.classification, 'unknown');
  assert.match(row.reason, /@acme\/billing/);
});

test('an unreadable base ref fails instead of passing', async () => {
  const { ctx, head } = scenario();
  const r = await ciCheck(ctx, { base: 'no-such-ref', head, host: fakeHost(), pr });
  assert.equal(r.ok, false);
  assert.match(only(r).reason, /could not list changed files/);
});

test('refs that look like options are refused', async () => {
  const { ctx, head } = scenario();
  const r = await ciCheck(ctx, { base: '--output=x', head, host: fakeHost(), pr });
  assert.equal(r.ok, false);
  assert.match(only(r).reason, /invalid/);
});

test('a consumer with no owning team fails with the teams.json hint', async () => {
  const teams = buildFixtureSnapshot().teams.filter((t) => t.id !== 'billing');
  const { ctx, base, head } = scenario({ snapshot: buildFixtureSnapshot({ generatedAt: new Date().toISOString(), teams }) });
  const r = await ciCheck(ctx, { base, head, host: fakeHost({ approvals: ['bob'] }), pr });
  assert.equal(r.ok, false);
  assert.equal(only(r).reason, 'no owning team for billing-svc; add it to teams.json');
});

test('a contract whose manifest entry and source are both deleted is still gated by the base manifest', async () => {
  const { ctx, base, head } = scenario({
    regenerate: false,
    mutate: (root) => {
      rmSync(join(root, SPEC));
      const path = join(root, '.ontology', 'manifest.json');
      const manifest = JSON.parse(readFileSync(path, 'utf8'));
      manifest.publishes = manifest.publishes.filter((p) => p.id !== CONTRACT);
      for (const el of ['GET /orders/{id}', 'POST /orders']) delete manifest.elementSchemas[el];
      writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
    },
  });
  const r = await ciCheck(ctx, { base, head, host: fakeHost({ approvals: [] }), pr });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.ok(r.results.some((x) => x.contractId === CONTRACT && x.status === 'fail'), JSON.stringify(r.results));
});

const editManifest = (root, fn) => {
  const path = join(root, '.ontology', 'manifest.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  fn(manifest, manifest.publishes.find((p) => p.id === CONTRACT));
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
};

function headManifestScenario(fn) {
  return scenario({
    regenerate: false,
    mutate: (root) => {
      writeFileSync(join(root, SPEC), removeCurrency(read(root, SPEC)));
      assert.equal(runCli(['extract', '--write'], { cwd: root }).code, 0);
      editManifest(root, fn);
    },
  });
}

test('a PR that sets its own contract policy to free is still gated by the base policy and fails', async () => {
  const { ctx, base, head } = headManifestScenario((_, c) => (c.policy = 'free'));
  const r = await ciCheck(ctx, { base, head, host: fakeHost({ approvals: [] }), pr });
  assert.equal(r.ok, false, JSON.stringify(r));
  const identity = r.results.find((x) => x.reason === 'contract identity/policy changed in this PR; review it separately');
  assert.equal(identity?.contractId, CONTRACT);
  const gate = r.results.find((x) => x.classification === 'breaking');
  assert.equal(gate.policy, 'breaking-needs-consumer-ack');
  assert.match(gate.reason, /@acme\/billing/);
});

test('a PR that renames its contract id is gated by the base id and its consumers', async () => {
  const { ctx, base, head } = headManifestScenario((_, c) => (c.id = 'orders-svc/orders-api-v2'));
  const r = await ciCheck(ctx, { base, head, host: fakeHost({ approvals: [] }), pr });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.ok(r.results.some((x) => x.contractId === CONTRACT && x.reason === 'contract identity/policy changed in this PR; review it separately'), JSON.stringify(r.results));
  const gate = r.results.find((x) => x.classification === 'breaking');
  assert.equal(gate.contractId, CONTRACT);
  assert.match(gate.reason, /@acme\/billing/);
});

test('a PR that changes formerly on an existing contract fails for review', async () => {
  const { ctx, base, head } = headManifestScenario((_, c) => (c.formerly = ['orders-svc/old-orders']));
  const r = await ciCheck(ctx, { base, head, host: fakeHost({ approvals: ['bob'] }), pr });
  assert.equal(r.ok, false);
  assert.deepEqual(r.results.filter((x) => x.status === 'fail').map((x) => [x.contractId, x.reason]), [[CONTRACT, 'contract identity/policy changed in this PR; review it separately']]);
});

test('a PR whose manifest names another repo id or a foreign contract id fails', async () => {
  for (const fn of [(m) => (m.repo.id = 'billing-svc'), (_, c) => (c.id = 'billing-svc/orders-api')]) {
    const { ctx, base, head } = headManifestScenario(fn);
    const host = fakeHost({ approvals: ['bob'] });
    const r = await ciCheck(ctx, { base, head, host, pr });
    assert.equal(r.ok, false, JSON.stringify(r));
    const row = only(r);
    assert.equal(row.contractId, 'manifest');
    assert.match(row.reason, /does not match 'orders-svc'|outside 'orders-svc\/'/);
    assert.equal(host.calls.length, 0);
  }
});

test('a policy made stricter in the head manifest applies to the PR', async () => {
  const { ctx, base, head } = headManifestScenario((_, c) => (c.policy = 'breaking-forbidden'));
  const r = await ciCheck(ctx, { base, head, host: fakeHost({ approvals: ['bob'] }), pr });
  const gate = r.results.find((x) => x.classification === 'breaking');
  assert.equal(gate.policy, 'breaking-forbidden');
  assert.equal(gate.status, 'fail');
});

test('a context without a snapshot fails', async () => {
  const r = await ciCheck({ snapshot: null, warnings: ['no map snapshot'] }, { base: 'a', head: 'b', host: fakeHost(), pr });
  assert.equal(r.ok, false);
});

function ghFetch({ reviews = [], author = 'olivia', labels = [] } = {}) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, headers: init?.headers });
    if (url.includes('/pulls/7/reviews')) return new Response(JSON.stringify(reviews));
    if (url.endsWith('/pulls/7')) return new Response(JSON.stringify({ labels: labels.map((name) => ({ name })), body: '', user: { login: author } }));
    return new Response('not found', { status: 404 });
  };
  impl.calls = calls;
  return impl;
}

async function cliRun(repoRoot, args, { fetchImpl, env = {} } = {}) {
  let stdout = '';
  let stderr = '';
  const io = {
    cwd: repoRoot,
    env: { ...env },
    fetchImpl,
    stdout: { write: (s) => (stdout += s) },
    stderr: { write: (s) => (stderr += s) },
  };
  const code = await run(args, io);
  return { code, stdout, stderr };
}

test('cli ci exits 0 with a billing approval and prints a table with PASS', async () => {
  const { repoRoot, base, head } = scenario();
  const fetchImpl = ghFetch({ reviews: [{ user: { login: 'bob' }, state: 'APPROVED' }] });
  const r = await cliRun(repoRoot, ['ci', '--base', base, '--head', head, '--pr', '7'], { fetchImpl, env: { GITHUB_TOKEN: 'tok' } });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /orders-svc\/orders-api\s+breaking\s+breaking-needs-consumer-ack\s+pass/);
  assert.match(r.stdout.trimEnd(), /PASS$/);
  assert.equal(fetchImpl.calls[0].headers.Authorization, 'Bearer tok');
});

test('cli ci exits 1 without approval, prints the reason and FAIL; --json has ok and results', async () => {
  const { repoRoot, base, head } = scenario();
  const fetchImpl = ghFetch();
  const text = await cliRun(repoRoot, ['ci', '--base', base, '--head', head, '--pr', '7'], { fetchImpl });
  assert.equal(text.code, 1);
  assert.match(text.stdout, /@acme\/billing/);
  assert.match(text.stdout.trimEnd(), /FAIL$/);

  const json = await cliRun(repoRoot, ['ci', '--base', base, '--head', head, '--pr', '7', '--json'], { fetchImpl });
  assert.equal(json.code, 1);
  const doc = JSON.parse(json.stdout);
  assert.equal(doc.ok, false);
  assert.equal(doc.results[0].contractId, CONTRACT);
});

test('cli ci reads the PR number from GITHUB_EVENT_PATH', async () => {
  const { repoRoot, base, head } = scenario();
  const eventPath = join(tmpDir('so-event-'), 'event.json');
  writeFileSync(eventPath, JSON.stringify({ pull_request: { number: 7 } }));
  const fetchImpl = ghFetch({ reviews: [{ user: { login: 'bob' }, state: 'APPROVED' }] });
  const env = { GITHUB_EVENT_PATH: eventPath, GITHUB_TOKEN: 'tok', GITHUB_API_URL: 'https://api.github.com' };
  const r = await cliRun(repoRoot, ['ci', '--base', base, '--head', head], { fetchImpl, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
});

test('cli ci fails with no pull request context when no number is available', async () => {
  const { repoRoot, base, head } = scenario();
  const r = await cliRun(repoRoot, ['ci', '--base', base, '--head', head], { fetchImpl: ghFetch() });
  assert.equal(r.code, 1);
  assert.match(r.stdout, /no pull request context/);
});

test('cli ci usage errors exit 2', async () => {
  const { repoRoot, base, head } = scenario();
  const bad = [['ci'], ['ci', '--base', base], ['ci', '--base', base, '--head', head, '--pr', 'x'], ['ci', '--base', base, '--head', head, '--host', 'svn']];
  for (const args of bad) {
    const r = await cliRun(repoRoot, args, { fetchImpl: ghFetch() });
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.stderr, /ontology:/);
  }
});

test('cli ci fails when the manifest drifts', async () => {
  const { repoRoot, base, head } = scenario({ edit: addOperation, regenerate: false });
  const r = await cliRun(repoRoot, ['ci', '--base', base, '--head', head, '--pr', '7'], { fetchImpl: ghFetch() });
  assert.equal(r.code, 1);
  assert.match(r.stdout, /drift/);
});

const template = (name) => readFileSync(join(pluginRoot, 'templates', 'ci', name), 'utf8');

test('github template wires triggers, pinned plugin, steps, permissions and dispatch', () => {
  const t = template('github-ontology.yml');
  for (const needle of [
    'pull_request:',
    'pull_request_review:',
    'push:',
    'fetch-depth: 0',
    'git clone --depth 1 --branch system-ontology-v0.1.0 https://github.com/carloluisito/system-ontology-plugin',
    'ontology.mjs" sync',
    'ontology.mjs" check',
    'ci --base "${{ github.sha }}^1" --head ${{ github.sha }}',
    'types: [opened, synchronize, reopened, labeled, unlabeled, edited]',
    'GIT_CONFIG_COUNT=1',
    'contents: read',
    'pull-requests: read',
    'gh api repos/${{ vars.ONTOLOGY_MAP_REPO }}/dispatches -f event_type=ontology-manifest-changed',
    '.ontology/manifest.json',
    'secrets.ONTOLOGY_DISPATCH_TOKEN',
    "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)",
  ]) assert.ok(t.includes(needle), `missing: ${needle}`);
  assert.match(t.split('\nname:')[0], /ONTOLOGY_DISPATCH_TOKEN[\s\S]*ONTOLOGY_MAP_REPO/);
  assert.ok(parseYaml(t).jobs.gate);
  assert.ok(!t.includes('git config --global'));
  assert.ok(!t.includes('pull_request.base.sha }} --head'));
});

test('gitlab template runs on merge requests with the pinned plugin and full history', () => {
  const t = template('gitlab-ontology.yml');
  for (const needle of [
    'merge_request_event',
    'GIT_DEPTH: "0"',
    'git clone --depth 1 --branch system-ontology-v0.1.0 https://github.com/carloluisito/system-ontology-plugin',
    'ontology.mjs" sync',
    'ontology.mjs" check',
    'ci --base "$CI_MERGE_REQUEST_DIFF_BASE_SHA" --head "$CI_COMMIT_SHA"',
    'GITLAB_TOKEN',
    '--form-string "token=',
    '--form-string "ref=',
    'GIT_CONFIG_COUNT=1',
    'add it to the `stages:` list',
    'ONTOLOGY_DISPATCH_TOKEN',
    '.ontology/manifest.json',
  ]) assert.ok(t.includes(needle), `missing: ${needle}`);
  assert.ok(parseYaml(t)['ontology-gate']);
  assert.ok(!t.includes('git config --global'));
  assert.equal(parseYaml(t).stages, undefined);
});

test('a public-path edit in a library without apiFile is gated through its dependents', async () => {
  const { repoRoot } = makeSyncedRepo('shared-money');
  const manifestPath = join(repoRoot, '.ontology', 'manifest.json');
  const manifest = JSON.parse(read(repoRoot, '.ontology/manifest.json'));
  delete manifest.libraries[0].apiFile;
  manifest.publishes = [];
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  sh(repoRoot, ['add', '-A']);
  sh(repoRoot, ['commit', '-q', '-m', 'drop apiFile']);
  const base = sh(repoRoot, ['rev-parse', 'HEAD']);
  writeFileSync(join(repoRoot, 'src', 'money.ts'), 'export {};\n');
  sh(repoRoot, ['commit', '-q', '-am', 'edit public path']);
  const head = sh(repoRoot, ['rev-parse', 'HEAD']);
  const ctx = loadContext(repoRoot);
  const sharedPr = { repo: { id: 'shared-money', host: 'github', url: 'https://github.com/acme/shared-money.git' }, number: 7 };

  const r = await ciCheck(ctx, { base, head, host: fakeHost({ approvals: ['olivia'] }), pr: sharedPr });
  assert.equal(r.ok, false, JSON.stringify(r));
  const row = only(r);
  assert.equal(row.contractId, 'library:shared-money');
  assert.equal(row.classification, 'unknown');
  assert.match(row.reason, /@acme\/billing/);

  const approved = await ciCheck(ctx, { base, head, host: fakeHost({ approvals: ['olivia', 'bob'] }), pr: sharedPr });
  assert.equal(approved.ok, true, JSON.stringify(approved));
});

test('a PR that changes the map config fails and the gate keeps using the base config', async () => {
  const { ctx, base, head } = scenario({
    mutate: (root) => {
      const path = join(root, '.ontology', 'config.json');
      const config = JSON.parse(readFileSync(path, 'utf8'));
      writeFileSync(path, JSON.stringify({ ...config, mapUrl: 'https://example.com/other-map.git' }));
    },
    regenerate: false,
  });
  const host = fakeHost({ approvals: ['bob'] });
  const r = await ciCheck(ctx, { base, head, host, pr });
  assert.equal(r.ok, false);
  assert.deepEqual(only(r), { contractId: 'config', classification: null, policy: null, status: 'fail', reason: 'map config changed in this PR; review it separately' });
  assert.equal(host.calls.length, 0);
});

test('reformatting the map config without changing it does not fail', async () => {
  const { ctx, base, head } = scenario({
    mutate: (root) => {
      const path = join(root, '.ontology', 'config.json');
      writeFileSync(path, JSON.stringify(JSON.parse(readFileSync(path, 'utf8')), null, 4));
    },
    regenerate: false,
  });
  const r = await ciCheck(ctx, { base, head, host: fakeHost(), pr });
  assert.deepEqual(r, { ok: true, results: [] });
});

test('cli ci rejects a --host that conflicts with the host declared in the map', async () => {
  const { repoRoot, base, head } = scenario();
  const r = await cliRun(repoRoot, ['ci', '--base', base, '--head', head, '--pr', '7', '--host', 'gitlab'], { fetchImpl: ghFetch() });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--host gitlab conflicts with host 'github' declared for orders-svc/);
  const same = await cliRun(repoRoot, ['ci', '--base', base, '--head', head, '--pr', '7', '--host', 'github'], { fetchImpl: ghFetch({ reviews: [{ user: { login: 'bob' }, state: 'APPROVED' }] }) });
  assert.equal(same.code, 0, same.stdout + same.stderr);
});

function adoptionScenario() {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  sh(repoRoot, ['rm', '-q', '.ontology/config.json']);
  sh(repoRoot, ['commit', '-q', '-m', 'unconfigured']);
  const base = sh(repoRoot, ['rev-parse', 'HEAD']);
  sh(repoRoot, ['checkout', '-q', 'HEAD~1', '--', '.ontology/config.json']);
  writeFileSync(join(repoRoot, SPEC), removeCurrency(read(repoRoot, SPEC)));
  sh(repoRoot, ['commit', '-q', '-am', 'add config and break the contract']);
  return { repoRoot, base, head: sh(repoRoot, ['rev-parse', 'HEAD']) };
}

test('a base without .ontology/config.json leaves the gate inactive for the PR that adds it', async () => {
  const { repoRoot, base, head } = adoptionScenario();
  const host = fakeHost();
  const r = await ciCheck(loadContext(repoRoot), { base, head, host, pr: null });
  assert.deepEqual(r, {
    ok: true,
    results: [{ contractId: '-', classification: null, policy: null, status: 'pass', reason: 'system-ontology not configured on base; gate inactive for this PR' }],
  });
  assert.equal(host.calls.length, 0);

  const cli = await cliRun(repoRoot, ['ci', '--base', base, '--head', head], { fetchImpl: ghFetch() });
  assert.equal(cli.code, 0, cli.stdout + cli.stderr);
  assert.match(cli.stdout, /gate inactive for this PR/);
  assert.match(cli.stdout.trimEnd(), /PASS$/);
});

test('a base config that exists but differs from head still fails', async () => {
  const { ctx, base, head } = scenario({
    mutate: (root) => writeFileSync(join(root, '.ontology', 'config.json'), JSON.stringify({ mapUrl: 'https://example.com/other.git', repoId: 'orders-svc' })),
    regenerate: false,
  });
  const r = await ciCheck(ctx, { base, head, host: fakeHost(), pr });
  assert.equal(only(r).contractId, 'config');
  assert.equal(r.ok, false);
});
