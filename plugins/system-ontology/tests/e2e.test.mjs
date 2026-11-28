import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { readJson, stableJson } from '../lib/json.mjs';
import { toPosix } from '../lib/paths.mjs';
import { makeRepo, pluginRoot, runCli, tmpDir } from './helpers.mjs';

const SPEC = 'api/openapi.yaml';
const CURRENCY = /^[ ]+currency:\r?\n[ ]+type: string\r?\n/m;
const CANCEL = ['  /orders/{id}/cancel:', '    post:', '      operationId: cancelOrder', '      responses:', "        '204':", '          description: Cancelled', ''].join('\n');

function sh(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function commitAll(dir, message) {
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', message]);
}

function buildOrg() {
  const parent = tmpDir('so-e2e-');
  const place = (fixture) => {
    const target = join(parent, fixture);
    renameSync(makeRepo(fixture), target);
    return target;
  };
  const services = ['orders-svc', 'billing-svc', 'notify-svc', 'shared-money'];
  const repos = Object.fromEntries(services.map((id) => [id, place(id)]));
  const mapDir = place('system-map');

  const entries = readJson(join(mapDir, 'repos.json')).map((e) => ({ ...e, host: 'git', url: toPosix(repos[e.id]) }));
  writeFileSync(join(mapDir, 'repos.json'), stableJson(entries));
  commitAll(mapDir, 'point repos at local clones');

  for (const [id, dir] of Object.entries(repos)) {
    const configPath = join(dir, '.ontology', 'config.json');
    writeFileSync(configPath, stableJson({ ...readJson(configPath), mapUrl: toPosix(mapDir) }));
    commitAll(dir, `${id}: point at local map`);
  }
  return { parent, mapDir, repos };
}

function cli(args, cwd, env, input) {
  return runCli(args, { cwd, env, input });
}

function guardEdit(cwd, env, edit) {
  const payload = { session_id: 'e2e', cwd, hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: edit };
  const r = cli(['guard'], cwd, env, JSON.stringify(payload));
  assert.equal(r.code, 0, r.stderr);
  return r.stdout.trim() ? JSON.parse(r.stdout) : null;
}

const decisionOf = (out) => out?.hookSpecificOutput?.permissionDecision ?? 'allow';

test('contract change flows from drift check through guard, impact and plan to a consumer branch', () => {
  const env = { CLAUDE_PLUGIN_DATA: tmpDir('so-e2e-data-') };
  const { parent, mapDir, repos } = buildOrg();
  const orders = repos['orders-svc'];
  const billing = repos['billing-svc'];

  const aggregated = cli(['aggregate', '--map', mapDir, '--write', '--json'], parent, env);
  assert.equal(aggregated.code, 0, aggregated.stderr);
  const { summary } = JSON.parse(aggregated.stdout);
  assert.deepEqual(summary.failed, []);
  assert.equal(summary.fetched.length, 4);
  commitAll(mapDir, 'snapshot');

  const synced = cli(['sync', '--json'], orders, env);
  assert.equal(synced.code, 0, synced.stderr);
  assert.equal(JSON.parse(synced.stdout).stale, false);

  const specPath = join(orders, SPEC);
  const original = readFileSync(specPath, 'utf8');
  const removeCurrency = { file_path: specPath, old_string: CURRENCY.exec(original)[0], new_string: '' };

  const denied = guardEdit(orders, env, removeCurrency);
  assert.equal(decisionOf(denied), 'deny');
  const reason = denied.hookSpecificOutput.permissionDecisionReason;
  assert.match(reason, /breaking change to contract orders-svc\/orders-api/);
  assert.match(reason, /billing-svc \(@acme\/billing\)/);
  assert.equal(readFileSync(specPath, 'utf8'), original, 'the denied edit never reached disk');

  const impact = cli(['impact', SPEC, '--json'], orders, env);
  assert.equal(impact.code, 0, impact.stderr);
  const [report] = JSON.parse(impact.stdout);
  assert.equal(report.proposed, true, 'impact reads the blocked edit');
  assert.equal(report.classification, 'breaking');
  assert.ok(report.consumers.some((c) => c.repo === 'billing-svc'), 'impact lists billing-svc');
  assert.match(cli(['impact', SPEC], orders, env).stdout, /proposed edit \(blocked\)/);

  const plan = cli(['plan', '--json'], orders, env);
  assert.equal(plan.code, 0, plan.stderr);
  const { steps, compatiblePath } = JSON.parse(plan.stdout);
  assert.equal(compatiblePath, true);
  const shape = [[1, 'orders-svc', 'publisher'], [2, 'billing-svc', 'consumer'], [3, 'orders-svc', 'publisher']];
  assert.deepEqual(steps.map((s) => [s.n, s.repo, s.role]), shape);

  assert.equal(decisionOf(guardEdit(orders, env, removeCurrency)), 'allow', 'the impact review lifts the block for this file');

  writeFileSync(specPath, original.replace(CURRENCY, '').replace(/^  \/orders:\r?\n/m, (line) => CANCEL + line));
  const drift = cli(['check'], orders, env);
  assert.equal(drift.code, 1, 'the new operation is not in the committed manifest');
  assert.match(drift.stdout, /POST \/orders\/\{id\}\/cancel/);
  const written = cli(['extract', '--write'], orders, env);
  assert.equal(written.code, 0, written.stderr);
  assert.equal(cli(['check'], orders, env).code, 0);

  const afterEdit = JSON.parse(cli(['impact', SPEC, '--json'], orders, env).stdout);
  assert.equal(afterEdit[0].proposed, undefined, 'the stale proposal is dropped once the file changes on disk');
  assert.deepEqual(JSON.parse(cli(['plan', '--json'], orders, env).stdout).steps.map((s) => [s.n, s.repo, s.role]), shape);

  const exec = cli(['plan-exec', '2', '--mode', 'branch', '--json'], orders, env);
  assert.equal(exec.code, 0, exec.stderr);
  assert.equal(JSON.parse(exec.stdout).ok, true);
  const branch = sh(billing, ['branch', '--show-current']);
  assert.match(branch, /^ontology\//);
});

function frontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  assert.ok(m, 'missing frontmatter block');
  const fields = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([a-z][a-z_-]*):\s*(.*)$/.exec(line);
    assert.ok(kv, `unparseable frontmatter line: ${line}`);
    fields[kv[1]] = kv[2].replace(/^"(.*)"$/, '$1');
  }
  return fields;
}

test('skills have valid frontmatter', () => {
  const dir = join(pluginRoot, 'skills');
  const names = readdirSync(dir).sort();
  assert.deepEqual(names, ['ask', 'impact', 'init', 'plan', 'where']);
  for (const name of names) {
    const text = readFileSync(join(dir, name, 'SKILL.md'), 'utf8');
    const fm = frontmatter(text);
    assert.equal(fm.name, name);
    assert.ok(fm.description.length >= 20, `${name}: description too short`);
    assert.ok(fm['when_to_use'], `${name}: when_to_use missing`);
    assert.ok(fm['argument-hint'], `${name}: argument-hint missing`);
    assert.match(fm['allowed-tools'], /^Bash\(node \*\)/);
    const git = /Bash\(git \*\)/.test(fm['allowed-tools']);
    assert.equal(git, name === 'plan' || name === 'init', `${name}: git/gh/glab tools only for plan and init`);
    assert.ok(text.includes('"${CLAUDE_PLUGIN_ROOT}/bin/ontology.mjs"'), `${name}: must call the CLI through CLAUDE_PLUGIN_ROOT`);
  }
});

test('skills are well formed: one frontmatter block, balanced fences, no placeholder in runnable lines', () => {
  const dir = join(pluginRoot, 'skills');
  for (const name of readdirSync(dir)) {
    const lines = readFileSync(join(dir, name, 'SKILL.md'), 'utf8').split(/\r?\n/);
    assert.equal(lines[0], '---', `${name}: must start with a frontmatter delimiter`);
    assert.equal(lines.filter((l) => l === '---').length, 2, `${name}: exactly one frontmatter block`);
    assert.ok(lines.indexOf('---', 1) > 1, `${name}: empty frontmatter`);

    const fences = lines.filter((l) => l.startsWith('```'));
    assert.equal(fences.length % 2, 0, `${name}: unbalanced code fences`);

    let inFence = false;
    for (const line of lines) {
      if (line.startsWith('```')) inFence = !inFence;
      else if (inFence) assert.ok(!line.includes('<argument>'), `${name}: literal <argument> in a code fence`);
    }
  }
  assert.match(readFileSync(join(pluginRoot, 'skills', 'plan', 'SKILL.md'), 'utf8'), /--search/);
});
