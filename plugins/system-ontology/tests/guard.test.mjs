import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { loadContext, mapCacheDir } from '../lib/cache.mjs';
import { applyEdit, evaluateGuard } from '../lib/guard.mjs';
import { readJson } from '../lib/json.mjs';
import { toPosix } from '../lib/paths.mjs';
import { pendingPaths, readPending } from '../lib/pending.mjs';
import { buildFixtureSnapshot, makeRepo, makeSyncedRepo, pluginRoot, runCli, tmpDir } from './helpers.mjs';

const ORDERS_SPEC = 'api/openapi.yaml';
const CURRENCY = /^[ ]+currency:\r?\n[ ]+type: string\r?\n/m;
const ROOT_POSIX = toPosix(pluginRoot);

const read = (repoRoot, rel) => readFileSync(join(repoRoot, rel), 'utf8');
const write = (repoRoot, rel, text) => {
  mkdirSync(dirname(join(repoRoot, rel)), { recursive: true });
  writeFileSync(join(repoRoot, rel), text);
};

function guard(repoRoot, tool, toolInput, { cwd = repoRoot, env } = {}) {
  const input = JSON.stringify({ session_id: 's1', cwd, hook_event_name: 'PreToolUse', tool_name: tool, tool_input: toolInput });
  const r = runCli(['guard'], { cwd, input, env });
  assert.equal(r.code, 0, `guard must exit 0, stderr: ${r.stderr}`);
  const out = r.stdout.trim();
  return { raw: r.stdout, out: out ? JSON.parse(out) : null };
}

const denyReason = (out) => {
  assert.equal(out?.hookSpecificOutput?.hookEventName, 'PreToolUse');
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  return out.hookSpecificOutput.permissionDecisionReason;
};

const removeCurrency = (repoRoot) => ({
  file_path: join(repoRoot, ORDERS_SPEC),
  old_string: CURRENCY.exec(read(repoRoot, ORDERS_SPEC))[0],
  new_string: '',
});

const addCancelOperation = (repoRoot) => ({
  file_path: join(repoRoot, ORDERS_SPEC),
  old_string: '  /orders:\n',
  new_string: "  /orders/{id}/cancel:\n    post:\n      operationId: cancelOrder\n      responses:\n        '204':\n          description: Cancelled\n  /orders:\n",
});

function withLf(repoRoot, rel) {
  const text = read(repoRoot, rel);
  write(repoRoot, rel, text.replace(/\r\n/g, '\n'));
}

test('breaking edit denied with consumer list', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  const { out } = guard(repoRoot, 'Edit', removeCurrency(repoRoot));
  const reason = denyReason(out);
  assert.match(reason, /this edit is a breaking change to contract orders-svc\/orders-api \(policy breaking-needs-consumer-ack\)/);
  assert.match(reason, /Consumers: billing-svc \(@acme\/billing\)\./);
  assert.ok(reason.includes(`node "${ROOT_POSIX}/bin/ontology.mjs" impact api/openapi.yaml`), reason);
  assert.ok(!reason.includes('${CLAUDE_PLUGIN_ROOT}'));
  assert.match(reason, /\(or \/system-ontology:impact\), then \/system-ontology:plan, before retrying\.$/);
  assert.ok(!reason.includes('cd "'), 'no cd prefix when the session is at the repo root');
});

test('retry after impact ack allowed', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  const edit = removeCurrency(repoRoot);
  denyReason(guard(repoRoot, 'Edit', edit).out);
  const impact = runCli(['impact', ORDERS_SPEC], { cwd: repoRoot });
  assert.equal(impact.code, 0, impact.stderr);
  const { out } = guard(repoRoot, 'Edit', edit);
  assert.equal(out.hookSpecificOutput, undefined);
  assert.match(out.systemMessage, /orders-svc\/orders-api is breaking; impact already reviewed \(1 consumer\)/);
});

test('a contract deny stores the proposed text for impact and plan; an allowed edit stores nothing', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  const edit = removeCurrency(repoRoot);
  const before = read(repoRoot, ORDERS_SPEC);
  denyReason(guard(repoRoot, 'Edit', edit).out);
  assert.equal(read(repoRoot, ORDERS_SPEC), before);
  assert.equal(readPending(repoRoot, ORDERS_SPEC), before.replace(edit.old_string, ''));

  const other = makeSyncedRepo('orders-svc').repoRoot;
  withLf(other, ORDERS_SPEC);
  guard(other, 'Edit', addCancelOperation(other));
  assert.deepEqual(pendingPaths(other), []);
});

test('additive edit allowed with message', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  withLf(repoRoot, ORDERS_SPEC);
  const { out } = guard(repoRoot, 'Edit', addCancelOperation(repoRoot));
  assert.deepEqual(Object.keys(out), ['systemMessage']);
  assert.match(out.systemMessage, /^system-ontology: edit to orders-svc\/orders-api is additive/);
  assert.ok(!out.systemMessage.includes('\n'));
});

test('free policy allowed', () => {
  const rules = { ...buildFixtureSnapshot().rules, policies: [{ contract: 'orders-svc/orders-api', policy: 'free' }] };
  const snapshot = buildFixtureSnapshot({ rules, generatedAt: new Date().toISOString() });
  const { repoRoot } = makeSyncedRepo('orders-svc', { snapshot });
  const { out } = guard(repoRoot, 'Edit', removeCurrency(repoRoot));
  assert.equal(out.hookSpecificOutput, undefined);
  assert.match(out.systemMessage, /orders-svc\/orders-api is breaking \(policy free, 1 consumer\)/);
});

test('breaking change to a contract with no consumers is allowed with a message', () => {
  const snapshot = buildFixtureSnapshot({ manifests: { 'notify-svc': null }, generatedAt: new Date().toISOString() });
  const { repoRoot } = makeSyncedRepo('billing-svc', { snapshot });
  const file = 'proto/invoice.proto';
  withLf(repoRoot, file);
  const { out } = guard(repoRoot, 'Edit', { file_path: join(repoRoot, file), old_string: '  rpc GetInvoice(GetInvoiceRequest) returns (Invoice);\n', new_string: '' });
  assert.equal(out.hookSpecificOutput, undefined);
  assert.match(out.systemMessage, /billing-svc\/invoice-rpc is breaking \(policy breaking-needs-consumer-ack, 0 consumers\)/);
});

test('edit under src/money denied as wrong home, lifted by where', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  const input = { file_path: join(repoRoot, 'src', 'money', 'format.ts'), content: 'export const rounding = 2;\n' };
  const reason = denyReason(guard(repoRoot, 'Write', input).out);
  assert.match(reason, /src\/money\/format\.ts matches a canonical-home rule for concept money/);
  assert.match(reason, /canonical home is shared-money\/src/);
  assert.ok(reason.includes(`node "${ROOT_POSIX}/bin/ontology.mjs" where ./src/money/format.ts`), reason);
  assert.match(reason, /\/system-ontology:where/);

  const where = runCli(['where', './src/money/format.ts'], { cwd: repoRoot });
  assert.equal(where.code, 0, where.stderr);
  assert.equal(guard(repoRoot, 'Write', input).out, null);
});

test('path rule does not apply inside the home repo', () => {
  const { repoRoot } = makeSyncedRepo('shared-money');
  const { out } = guard(repoRoot, 'Write', { file_path: join(repoRoot, 'src', 'money', 'round.ts'), content: 'export const rounding = 2;\n' });
  assert.equal(out, null);
});

test('NotebookEdit applies path rules only', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  const notebook = { notebook_path: join(repoRoot, 'money', 'analysis.ipynb'), new_source: 'x', edit_mode: 'replace' };
  denyReason(guard(repoRoot, 'NotebookEdit', notebook).out);
  const plain = { notebook_path: join(repoRoot, 'notes', 'analysis.ipynb'), new_source: 'x' };
  assert.equal(guard(repoRoot, 'NotebookEdit', plain).out, null);
});

test('new file currencyFormat.ts soft-denied once then allowed', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  const input = { file_path: join(repoRoot, 'src', 'currencyFormat.ts'), content: 'export function currencyFormat(n: number) {\n  return String(n);\n}\n' };
  const reason = denyReason(guard(repoRoot, 'Write', input).out);
  assert.match(reason, /looks like concept money/);
  assert.match(reason, /\(alias:currency in currencyFormat\) whose home is shared-money\/src\/\./);
  assert.match(reason, /Run \/system-ontology:where\. If it belongs here, retry and say why in your reply\.$/);
  assert.equal(guard(repoRoot, 'Write', input).out, null);
});

test('meaning deny names the first match, lists the others, and one retry clears all', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  const input = { file_path: join(repoRoot, 'src', 'pricing.ts'), content: 'export function formatMoney(n: number) {\n  return String(n);\n}\n' };
  const reason = denyReason(guard(repoRoot, 'Write', input).out);
  assert.match(reason, /looks like concept money/);
  assert.match(reason, /Also matches: symbol formatMoney \(shared-money\/src\/\)\./);
  assert.equal(guard(repoRoot, 'Write', input).out, null);
});

test('meaning check only runs for new files or new declarations', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  write(repoRoot, 'src/pricing.ts', 'export function formatMoney(n: number) {\n  return String(n);\n}\n');
  const unrelated = { file_path: join(repoRoot, 'src', 'pricing.ts'), old_string: 'String(n)', new_string: 'n.toFixed(2)' };
  assert.equal(guard(repoRoot, 'Edit', unrelated).out, null);
  const adds = { file_path: join(repoRoot, 'src', 'pricing.ts'), old_string: 'export function formatMoney', new_string: 'export function parseMoney(s: string) {\n  return Number(s);\n}\nexport function formatMoney' };
  assert.match(denyReason(guard(repoRoot, 'Edit', adds).out), /symbol parseMoney/);
});

test('repo without .ontology produces no output', () => {
  const repoRoot = makeRepo('');
  const { raw } = guard(repoRoot, 'Write', { file_path: join(repoRoot, 'src', 'money', 'a.ts'), content: 'x' });
  assert.equal(raw, '');
});

test('file outside any git repo produces no output', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  const dir = tmpDir('so-nogit-');
  const { raw } = guard(repoRoot, 'Write', { file_path: join(dir, 'money', 'a.ts'), content: 'x' });
  assert.equal(raw, '');
});

test('backslash Windows path resolves', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  const edit = removeCurrency(repoRoot);
  const native = process.platform === 'win32' ? join(repoRoot, 'api', 'openapi.yaml').replace(/\//g, '\\') : join(repoRoot, 'api', 'openapi.yaml');
  if (process.platform === 'win32') assert.ok(native.includes('\\'));
  const reason = denyReason(guard(repoRoot, 'Edit', { ...edit, file_path: native }).out);
  assert.match(reason, /contract orders-svc\/orders-api/);
  assert.ok(reason.includes('impact api/openapi.yaml'), 'relPath is POSIX and repo-relative');
});

test('relative file_path resolves against the hook cwd', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  const edit = { ...removeCurrency(repoRoot), file_path: ORDERS_SPEC };
  denyReason(guard(repoRoot, 'Edit', edit).out);
});

test('file in a sibling repo resolves from the file, and the command changes directory', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  const elsewhere = tmpDir('so-session-');
  const reason = denyReason(guard(repoRoot, 'Edit', removeCurrency(repoRoot), { cwd: elsewhere }).out);
  assert.ok(reason.includes(`cd "${toPosix(repoRoot)}" && node "${ROOT_POSIX}/bin/ontology.mjs" impact api/openapi.yaml`), reason);
});

test('missing cache gives a systemMessage', () => {
  const repoRoot = makeRepo('orders-svc');
  const { out } = guard(repoRoot, 'Write', { file_path: join(repoRoot, 'src', 'a.ts'), content: 'x' }, { env: { CLAUDE_PLUGIN_DATA: tmpDir('so-empty-') } });
  assert.deepEqual(out, { systemMessage: 'system-ontology: no cached system map; edit not checked. Run /system-ontology:init or check .ontology/config.json' });
});

test('an invalid config.json is named in the message instead of a missing map', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  writeFileSync(join(repoRoot, '.ontology', 'config.json'), JSON.stringify({ repoId: 'orders-svc' }));
  const { out } = guard(repoRoot, 'Write', { file_path: join(repoRoot, 'src', 'a.ts'), content: 'x' });
  assert.match(out.systemMessage, /^system-ontology: \.ontology\/config\.json is invalid: .+; edit not checked$/);
  assert.ok(!out.systemMessage.includes('no cached system map'));
});

test('malformed snapshot.json is treated as a missing map', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  const dir = mapCacheDir(readJson(join(repoRoot, '.ontology', 'config.json')).mapUrl);
  writeFileSync(join(dir, 'snapshot.json'), '{not json');
  const { out } = guard(repoRoot, 'Write', { file_path: join(repoRoot, 'src', 'a.ts'), content: 'x' });
  assert.match(out.systemMessage, /^system-ontology: no cached system map; edit not checked/);
});

test('a snapshot that breaks rule evaluation gives a guard error systemMessage and exit 0', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  const dir = mapCacheDir(readJson(join(repoRoot, '.ontology', 'config.json')).mapUrl);
  writeFileSync(join(dir, 'snapshot.json'), JSON.stringify({ repos: {}, rules: { canonicalHomes: [null] } }));
  const { out } = guard(repoRoot, 'Write', { file_path: join(repoRoot, 'src', 'a.ts'), content: 'x' });
  assert.match(out.systemMessage, /^system-ontology guard error: .+ \(edit allowed\)$/);
});

test('invalid stdin JSON gives a guard error systemMessage and exit 0', () => {
  const r = runCli(['guard'], { input: '{nope' });
  assert.equal(r.code, 0);
  assert.match(JSON.parse(r.stdout).systemMessage, /^system-ontology guard error: .+ \(edit allowed\)$/);
  const empty = runCli(['guard'], { input: '' });
  assert.equal(empty.code, 0);
  assert.match(JSON.parse(empty.stdout).systemMessage, /^system-ontology guard error:/);
});

test('Edit with absent old_string is allowed without output', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  const { raw } = guard(repoRoot, 'Edit', { file_path: join(repoRoot, ORDERS_SPEC), old_string: 'no such text anywhere', new_string: '' });
  assert.equal(raw, '');
  const missingFile = guard(repoRoot, 'Edit', { file_path: join(repoRoot, 'src', 'money', 'x.ts'), old_string: 'a', new_string: 'b' });
  assert.equal(missingFile.raw, '');
});

test('tools the guard does not cover are allowed without output', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  assert.equal(guard(repoRoot, 'Read', { file_path: join(repoRoot, ORDERS_SPEC) }).raw, '');
  assert.equal(guard(repoRoot, 'Bash', { command: 'ls' }).raw, '');
  assert.equal(guard(repoRoot, 'Write', { content: 'no path' }).raw, '');
});

test('LF old_string matches a CRLF file', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  write(repoRoot, ORDERS_SPEC, read(repoRoot, ORDERS_SPEC).replace(/\r?\n/g, '\r\n'));
  const edit = { ...removeCurrency(repoRoot) };
  edit.old_string = edit.old_string.replace(/\r\n/g, '\n');
  denyReason(guard(repoRoot, 'Edit', edit).out);
});

test('MultiEdit is applied sequentially and diffed as a whole', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  withLf(repoRoot, ORDERS_SPEC);
  const file_path = join(repoRoot, ORDERS_SPEC);
  const breaking = { file_path, edits: [{ old_string: '        currency:\n          type: string\n', new_string: '' }, { old_string: 'title: Orders API', new_string: 'title: Orders' }] };
  denyReason(guard(repoRoot, 'MultiEdit', breaking).out);
  const failing = { file_path, edits: [{ old_string: 'title: Orders API', new_string: 'title: Orders' }, { old_string: 'title: Orders API', new_string: 'x' }] };
  assert.equal(guard(repoRoot, 'MultiEdit', failing).raw, '');
});

test('stale snapshot appends its age to the reason and the message', () => {
  const generatedAt = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
  const { repoRoot } = makeSyncedRepo('orders-svc', { snapshot: buildFixtureSnapshot({ generatedAt }) });
  const reason = denyReason(guard(repoRoot, 'Edit', removeCurrency(repoRoot)).out);
  assert.ok(reason.endsWith(' (system map is 10 days old)'), reason);
  withLf(repoRoot, ORDERS_SPEC);
  const { out } = guard(repoRoot, 'Edit', addCancelOperation(repoRoot));
  assert.ok(out.systemMessage.endsWith(' (system map is 10 days old)'), out.systemMessage);
});

test('guard on the fixture completes well within the hook budget', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  const edit = removeCurrency(repoRoot);
  const started = Date.now();
  denyReason(guard(repoRoot, 'Edit', edit).out);
  assert.ok(Date.now() - started < 2000, `guard took ${Date.now() - started}ms`);
});

test('applyEdit', () => {
  assert.deepEqual(applyEdit('Write', { content: 'new' }, null), { newText: 'new', isNewFile: true });
  assert.deepEqual(applyEdit('Write', { content: 'new' }, 'old'), { newText: 'new', isNewFile: false });
  assert.equal(applyEdit('Edit', { old_string: 'a', new_string: 'b' }, 'aXa').newText, 'bXa');
  assert.equal(applyEdit('Edit', { old_string: 'a', new_string: 'b', replace_all: true }, 'aXa').newText, 'bXb');
  assert.equal(applyEdit('Edit', { old_string: 'a', new_string: '$&$1' }, 'a').newText, '$&$1');
  assert.equal(applyEdit('Edit', { old_string: 'zzz', new_string: 'b' }, 'aXa').newText, null);
  assert.equal(applyEdit('Edit', { old_string: 'a', new_string: 'b' }, null).newText, null);
  assert.deepEqual(applyEdit('Edit', { old_string: '', new_string: 'fresh' }, null), { newText: 'fresh', isNewFile: true });
  assert.equal(applyEdit('Edit', { old_string: 'a\nb', new_string: 'c\nd' }, 'x\r\na\r\nb\r\n').newText, 'x\r\nc\r\nd\r\n');
  assert.equal(applyEdit('MultiEdit', { edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'b', new_string: 'c' }] }, 'a').newText, 'c');
  assert.equal(applyEdit('MultiEdit', { edits: [{ old_string: 'q', new_string: 'b' }] }, 'a').newText, null);
  assert.equal(applyEdit('NotebookEdit', { notebook_path: 'n.ipynb' }, '{}').newText, null);
});

test('evaluateGuard takes an injectable context loader', () => {
  const calls = [];
  const result = evaluateGuard(
    { tool_name: 'Write', cwd: tmpDir('so-inject-'), tool_input: { file_path: 'a.ts', content: 'x' } },
    { loadContextFn: (dir) => { calls.push(dir); return null; } },
  );
  assert.deepEqual(result, { decision: 'allow' });
  assert.equal(calls.length, 1);
});

test('hooks.json registers the PreToolUse guard and keeps SessionStart', () => {
  const { hooks } = readJson(join(pluginRoot, 'hooks', 'hooks.json'));
  assert.ok(hooks.SessionStart);
  assert.deepEqual(hooks.PreToolUse, [{
    matcher: 'Edit|Write|MultiEdit|NotebookEdit',
    hooks: [{ type: 'command', command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/bin/ontology.mjs', 'guard'], timeout: 5 }],
  }]);
});

test('root-level new file denied by a file-name rule is lifted by the suggested where command', () => {
  const rules = { ...buildFixtureSnapshot().rules, duplication: [{ library: 'shared-money', symbols: [], fileNames: ['currency*.ts'] }] };
  const { repoRoot } = makeSyncedRepo('orders-svc', { snapshot: buildFixtureSnapshot({ rules, generatedAt: new Date().toISOString() }) });
  const input = { file_path: join(repoRoot, 'currencyRates.ts'), content: 'export const rates = 1;\n' };
  const reason = denyReason(guard(repoRoot, 'Write', input).out);
  assert.ok(reason.includes('where ./currencyRates.ts'), reason);
  const where = runCli(['where', './currencyRates.ts'], { cwd: repoRoot });
  assert.equal(where.code, 0, where.stderr);
  assert.equal(guard(repoRoot, 'Write', input).out, null);
});

test('a new file whose stem is a generic name is never matched against shared symbols', () => {
  const rules = { ...buildFixtureSnapshot().rules, duplication: [{ library: 'shared-money', symbols: ['config', 'logger', 'client', 'server', 'app', 'constants', 'Errors', 'formatMoney'] }] };
  const { repoRoot } = makeSyncedRepo('orders-svc', { snapshot: buildFixtureSnapshot({ rules, generatedAt: new Date().toISOString() }) });
  for (const name of ['config', 'logger', 'client', 'server', 'app', 'constants', 'Errors']) {
    const input = { file_path: join(repoRoot, 'lib', `${name}.ts`), content: 'export const x = 1;\n' };
    assert.equal(guard(repoRoot, 'Write', input).out, null, name);
  }
  const control = { file_path: join(repoRoot, 'lib', 'formatMoney.ts'), content: 'export const x = 1;\n' };
  assert.match(denyReason(guard(repoRoot, 'Write', control).out), /symbol formatMoney/);
});

test('where treats ./ arguments as paths even for files that do not exist', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  const r = runCli(['where', './src/money/none.ts', '--json'], { cwd: repoRoot });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).repo, 'shared-money');
});

test('file-stem-only and test-path files are not meaning-denied', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  const body = 'export const total = 1;\n';
  for (const rel of ['tests/money.test.ts', 'src/orders/priceTotal.ts', 'src/currency.ts']) {
    assert.equal(guard(repoRoot, 'Write', { file_path: join(repoRoot, rel), content: body }).raw, '', rel);
  }
  const mocked = { file_path: join(repoRoot, 'src', '__tests__', 'x.ts'), content: 'export function formatMoney() {}\n' };
  assert.equal(guard(repoRoot, 'Write', mocked).raw, '');
});

test('a file named exactly like a shared symbol is soft-denied; a declared concept term in a new src file is too', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  const named = guard(repoRoot, 'Write', { file_path: join(repoRoot, 'src', 'formatMoney.ts'), content: 'export const total = 1;\n' });
  assert.match(denyReason(named.out), /looks like symbol formatMoney/);
  const declared = guard(repoRoot, 'Write', { file_path: join(repoRoot, 'src', 'formatting.ts'), content: 'export function currencyFormat() {}\n' });
  assert.match(denyReason(declared.out), /looks like concept money \(alias:currency in currencyFormat\)/);
});

test('neutral contract edit is silent', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  withLf(repoRoot, ORDERS_SPEC);
  const edit = { file_path: join(repoRoot, ORDERS_SPEC), old_string: 'title: Orders API', new_string: 'title: Orders' };
  assert.equal(guard(repoRoot, 'Edit', edit).raw, '');
});

test('shell metacharacters in the repo path and file path are escaped in the suggested command', () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  const real = loadContext(repoRoot);
  const weirdRoot = join(tmpDir('so-weird-'), 'a$(touch x)`b');
  const ctx = { ...real, repoRoot: weirdRoot };
  const file = join(weirdRoot, 'src', 'money', 'it`s $HOME.ts');
  const result = evaluateGuard(
    { tool_name: 'Write', cwd: tmpDir('so-session-'), tool_input: { file_path: file, content: 'x' } },
    { loadContextFn: () => ctx },
  );
  assert.equal(result.decision, 'deny');
  const escapedRoot = toPosix(weirdRoot).replace(/([\\$`"])/g, '\\$1');
  assert.ok(result.reason.includes(`cd "${escapedRoot}" && node "${ROOT_POSIX}/bin/ontology.mjs" where "./src/money/it\\\`s \\$HOME.ts"`), result.reason);
});
