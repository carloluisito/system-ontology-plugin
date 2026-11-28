import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeRepo, makeSyncedRepo, pluginRoot } from './helpers.mjs';

const bin = join(pluginRoot, 'bin', 'ontology.mjs');

class Client {
  constructor(cwd) {
    this.lines = [];
    this.waiting = [];
    this.stderr = '';
    this.buffer = '';
    this.child = spawn(process.execPath, [bin, 'mcp'], { cwd, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (d) => { this.stderr += d; });
    this.child.stdout.on('data', (d) => {
      this.buffer += d;
      let nl;
      while ((nl = this.buffer.indexOf('\n')) !== -1) {
        this.push(this.buffer.slice(0, nl));
        this.buffer = this.buffer.slice(nl + 1);
      }
    });
    this.exited = new Promise((resolve) => this.child.on('close', (code) => resolve(code)));
  }

  push(line) {
    const waiter = this.waiting.shift();
    if (waiter) waiter(line);
    else this.lines.push(line);
  }

  write(raw) {
    this.child.stdin.write(raw);
  }

  send(message) {
    this.write(`${JSON.stringify(message)}\n`);
  }

  nextLine() {
    if (this.lines.length) return Promise.resolve(this.lines.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for a server line')), 10000);
      this.waiting.push((line) => { clearTimeout(timer); resolve(line); });
    });
  }

  async next() {
    return JSON.parse(await this.nextLine());
  }

  async request(method, params, id = 1) {
    this.send({ jsonrpc: '2.0', id, method, ...(params !== undefined && { params }) });
    return this.next();
  }

  async call(name, args) {
    const res = await this.request('tools/call', { name, arguments: args });
    assert.ok(res.result, JSON.stringify(res));
    return res.result;
  }

  async close() {
    this.child.stdin.end();
    return this.exited;
  }
}

const body = (result) => JSON.parse(result.content[0].text);

async function withServer(cwd, fn) {
  const client = new Client(cwd);
  try {
    await fn(client);
  } finally {
    if (client.child.exitCode === null) client.child.kill();
  }
}

test('initialize handshake', async () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  const { version } = JSON.parse(readFileSync(join(pluginRoot, '.claude-plugin', 'plugin.json'), 'utf8'));
  await withServer(repoRoot, async (c) => {
    const res = await c.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    assert.deepEqual(res, {
      jsonrpc: '2.0',
      id: 1,
      result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'system-ontology', version } },
    });
    const unknown = await c.request('initialize', { protocolVersion: '1999-01-01' }, 2);
    assert.equal(unknown.result.protocolVersion, '2025-06-18');
    const missing = await c.request('initialize', undefined, 3);
    assert.equal(missing.result.protocolVersion, '2025-06-18');

    c.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    c.send({ jsonrpc: '2.0', method: 'notifications/whatever', params: {} });
    const pong = await c.request('ping', undefined, 4);
    assert.deepEqual(pong, { jsonrpc: '2.0', id: 4, result: {} });
    assert.equal(c.lines.length, 0);
  });
});

test('tools/list returns 5 tools with inputSchema', async () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  await withServer(repoRoot, async (c) => {
    const { result } = await c.request('tools/list');
    assert.deepEqual(result.tools.map((t) => t.name), ['consumers_of', 'impact_of', 'canonical_home', 'resolve_concept', 'snapshot_info']);
    for (const tool of result.tools) {
      assert.equal(typeof tool.description, 'string');
      assert.ok(tool.description.length > 10, tool.name);
      assert.equal(tool.inputSchema.type, 'object');
      assert.equal(typeof tool.inputSchema.properties, 'object');
      assert.ok(Array.isArray(tool.inputSchema.required));
      assert.equal(tool.inputSchema.additionalProperties, false);
    }
    const byName = Object.fromEntries(result.tools.map((t) => [t.name, t.inputSchema]));
    assert.deepEqual(byName.consumers_of.required, ['contract']);
    assert.deepEqual(byName.impact_of.required, []);
  });
});

test('consumers_of order-events returns two', async () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  await withServer(repoRoot, async (c) => {
    const result = await c.call('consumers_of', { contract: 'orders-svc/order-events' });
    assert.equal(result.isError, undefined);
    assert.equal(result.content[0].type, 'text');
    const out = body(result);
    assert.equal(out.contract, 'orders-svc/order-events');
    assert.equal(out.consumers.length, 2);
    assert.deepEqual(out.consumers.map((x) => x.repo).sort(), ['billing-svc', 'notify-svc']);

    const filtered = body(await c.call('consumers_of', { contract: 'orders-svc/order-events', elements: ['event:Nope'] }));
    assert.deepEqual(filtered.elements, ['event:Nope']);
    assert.deepEqual(filtered.consumers.map((x) => x.repo), ['notify-svc']);

    const missing = await c.call('consumers_of', { contract: 'orders-svc/nope' });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /no contract/);
  });
});

test('unknown method returns -32601', async () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  await withServer(repoRoot, async (c) => {
    const res = await c.request('resources/list');
    assert.equal(res.error.code, -32601);
    assert.equal(res.id, 1);
    const proto = await c.request('toString', undefined, 2);
    assert.equal(proto.error.code, -32601);
  });
});

test('malformed JSON line returns -32700 and the server keeps running', async () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  await withServer(repoRoot, async (c) => {
    c.write('{not json\n');
    const bad = await c.next();
    assert.equal(bad.error.code, -32700);
    assert.equal(bad.id, null);
    assert.equal((await c.request('ping')).error, undefined);
  });
});

test('lines split across chunks, CRLF and blank lines are handled', async () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  await withServer(repoRoot, async (c) => {
    const line = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' });
    c.write(line.slice(0, 10));
    await new Promise((r) => setTimeout(r, 50));
    c.write(`${line.slice(10)}\r\n\r\n`);
    assert.equal((await c.next()).id, 7);

    c.write(`${JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'ping' })}\n${JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping' })}\n`);
    assert.equal((await c.next()).id, 8);
    assert.equal((await c.next()).id, 9);

    c.write(JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'ping' }));
    const closed = c.close();
    assert.equal((await c.next()).id, 10);
    assert.equal(await closed, 0);
  });
});

test('a line over 1MB gets one parse error and is discarded', async () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  await withServer(repoRoot, async (c) => {
    c.write(`{"jsonrpc":"2.0","id":1,"method":"ping","params":"${'x'.repeat(1024 * 1024 + 10)}"}\n`);
    const big = await c.next();
    assert.equal(big.error.code, -32700);
    assert.equal((await c.request('ping', undefined, 2)).id, 2);

    c.write('y'.repeat(300 * 1024));
    c.write('y'.repeat(300 * 1024));
    c.write('y'.repeat(300 * 1024));
    c.write('y'.repeat(300 * 1024));
    const streamed = await c.next();
    assert.equal(streamed.error.code, -32700);
    c.write('tail of the discarded line\n');
    assert.equal((await c.request('ping', undefined, 3)).id, 3);
    assert.equal(c.lines.length, 0);
  });
});

test('batch requests are rejected with one -32600 response', async () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  await withServer(repoRoot, async (c) => {
    c.write(`${JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 2, method: 'ping' }])}\n`);
    const res = await c.next();
    assert.equal(res.error.code, -32600);
    assert.match(res.error.message, /batch not supported/);
    assert.equal((await c.request('ping', undefined, 3)).id, 3);
    assert.equal(c.lines.length, 0);
  });
});

test('invalid requests get -32600', async () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  await withServer(repoRoot, async (c) => {
    c.send('just a string');
    assert.equal((await c.next()).error.code, -32600);
    c.send({ jsonrpc: '2.0', id: {}, method: 'ping' });
    assert.equal((await c.next()).error.code, -32600);
    c.send({ id: 5, method: 'ping' });
    const res = await c.next();
    assert.equal(res.error.code, -32600);
    assert.equal(res.id, 5);
  });
});

test('tools/call errors: unknown tool is -32602, bad arguments are isError results', async () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  await withServer(repoRoot, async (c) => {
    const unknown = await c.request('tools/call', { name: 'delete_everything', arguments: {} });
    assert.equal(unknown.error.code, -32602);
    const noName = await c.request('tools/call', {}, 2);
    assert.equal(noName.error.code, -32602);

    for (const [name, args] of [
      ['consumers_of', {}],
      ['consumers_of', { contract: 5 }],
      ['consumers_of', { contract: 'x', extra: true }],
      ['consumers_of', { contract: 'x', elements: [1] }],
      ['impact_of', { path: '' }],
      ['snapshot_info', { surprise: 1 }],
      ['resolve_concept', 'money'],
    ]) {
      const result = await c.call(name, args);
      assert.equal(result.isError, true, `${name} ${JSON.stringify(args)}`);
      assert.match(result.content[0].text, /invalid arguments/);
    }
  });
});

test('impact_of: working tree, a contract source, and paths outside the repo', async () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  await withServer(repoRoot, async (c) => {
    const clean = body(await c.call('impact_of', {}));
    assert.deepEqual(clean.reports, []);

    const spec = join(repoRoot, 'api', 'openapi.yaml');
    const original = readFileSync(spec, 'utf8');
    const trimmed = original.replace(/\n {2}\/orders:[\s\S]*?(?=\n {2}\/|\ncomponents:|$)/, '');
    assert.notEqual(trimmed, original);
    writeFileSync(spec, trimmed);

    const rel = body(await c.call('impact_of', { path: 'api/openapi.yaml' }));
    assert.equal(rel.reports.length, 1);
    assert.equal(rel.reports[0].classification, 'breaking');
    const abs = body(await c.call('impact_of', { path: spec }));
    assert.deepEqual(abs.reports, rel.reports);
    const tree = body(await c.call('impact_of', {}));
    assert.deepEqual(tree.reports, rel.reports);

    const notSource = body(await c.call('impact_of', { path: 'README.md' }));
    assert.deepEqual(notSource.reports, []);
    assert.match(notSource.note, /not a published contract source/);

    for (const path of ['../elsewhere/file.txt', join(repoRoot, '..', 'other', 'file.txt')]) {
      const outside = await c.call('impact_of', { path });
      assert.equal(outside.isError, true);
      assert.match(outside.content[0].text, /outside the repository/);
    }
  });
});

test('canonical_home resolves paths and concepts like the CLI', async () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  await withServer(repoRoot, async (c) => {
    const byPath = body(await c.call('canonical_home', { query: './src/money/format.ts' })).home;
    assert.equal(byPath.repo, 'shared-money');
    const bare = body(await c.call('canonical_home', { query: 'src/money/format.ts' })).home;
    assert.deepEqual(bare, byPath);
    const byConcept = body(await c.call('canonical_home', { query: 'currency' })).home;
    assert.equal(byConcept.repo, 'shared-money');
    assert.equal(byConcept.concept, 'money');
    const none = body(await c.call('canonical_home', { query: 'src/unrelated/thing.ts' }));
    assert.equal(none.home, null);
    assert.match(none.hint, /no canonical home/);
    const outside = await c.call('canonical_home', { query: '../escape/file.ts' });
    assert.equal(outside.isError, true);
  });
});

test('resolve_concept matches ids and aliases case-insensitively', async () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  await withServer(repoRoot, async (c) => {
    for (const term of ['money', 'Money', 'CURRENCY', 'price']) {
      assert.equal(body(await c.call('resolve_concept', { term })).concept.id, 'money', term);
    }
    const miss = body(await c.call('resolve_concept', { term: 'warp drive' }));
    assert.equal(miss.concept, null);
    assert.match(miss.hint, /warp drive/);
  });
});

test('snapshot_info reports the cached snapshot', async () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  await withServer(repoRoot, async (c) => {
    const info = body(await c.call('snapshot_info', {}));
    assert.deepEqual(Object.keys(info).sort(), ['ageDays', 'fetchErrors', 'generatedAt', 'mapCommit', 'repos', 'snapshot', 'stale', 'warnings']);
    assert.match(info.mapCommit, /^[0-9a-f]{40,64}$/);
    assert.equal(info.repos, 4);
    assert.equal(info.stale, false);
    assert.equal(info.ageDays, 0);
    assert.deepEqual(info.fetchErrors, []);
  });
});

test('every tool result carries the snapshot commit, age, staleness and fetch-error count', async () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  await withServer(repoRoot, async (c) => {
    const calls = [['consumers_of', { contract: 'orders-svc/orders-api' }], ['impact_of', {}], ['canonical_home', { query: 'src/money/x.ts' }], ['resolve_concept', { term: 'money' }], ['snapshot_info', {}]];
    for (const [name, args] of calls) {
      const { snapshot } = body(await c.call(name, args));
      assert.deepEqual(Object.keys(snapshot).sort(), ['ageDays', 'commit', 'fetchErrors', 'stale'], name);
      assert.match(snapshot.commit, /^[0-9a-f]{40,64}$/, name);
      assert.equal(snapshot.stale, false, name);
      assert.equal(snapshot.fetchErrors, 0, name);
    }
  });
});

test('without .ontology/config.json every tool explains the missing config', async () => {
  const repoRoot = makeRepo('does-not-exist');
  await withServer(repoRoot, async (c) => {
    for (const [name, args] of [['consumers_of', { contract: 'a/b' }], ['impact_of', {}], ['canonical_home', { query: 'x' }], ['resolve_concept', { term: 'x' }], ['snapshot_info', {}]]) {
      const result = await c.call(name, args);
      assert.equal(result.isError, undefined, name);
      assert.match(result.content[0].text, /\.ontology\/config\.json/);
    }
  });
});

test('closing stdin exits 0 and stdout carries only protocol messages', async () => {
  const { repoRoot } = makeSyncedRepo('orders-svc');
  const c = new Client(repoRoot);
  c.send({ jsonrpc: '2.0', id: 1, method: 'ping' });
  c.write('garbage\n');
  const code = await c.close();
  assert.equal(code, 0);
  const lines = [...c.lines, ...c.buffer.split('\n')].filter(Boolean);
  assert.equal(lines.length, 2);
  for (const line of lines) assert.equal(JSON.parse(line).jsonrpc, '2.0');
});

test('.mcp.json declares the server through CLAUDE_PLUGIN_ROOT', () => {
  const config = JSON.parse(readFileSync(join(pluginRoot, '.mcp.json'), 'utf8'));
  assert.deepEqual(config, { mcpServers: { 'system-ontology': { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/bin/ontology.mjs', 'mcp'] } } });
});
