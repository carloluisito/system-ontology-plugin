import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { test } from 'node:test';
import { loadSchema, validate } from '../lib/schema.mjs';

const manifest = () => ({
  schemaVersion: 1,
  repo: { id: 'orders-svc', url: 'https://github.com/acme/orders-svc', kind: 'service' },
  services: [{ id: 'orders', owners: ['@acme/orders'] }],
  publishes: [
    { id: 'orders-svc/orders-api', kind: 'http', sources: ['api/openapi.yaml'], elements: ['GET /orders/{id}'], source: 'extracted' },
  ],
  consumes: [],
  dependsOn: [],
  libraries: [],
  dataStores: [],
  owners: [],
});

test('valid manifest passes', () => {
  const r = validate(manifest(), loadSchema('manifest'));
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
});

test('bad contract id reported with pointer', () => {
  const m = manifest();
  m.publishes[0].id = 'Orders';
  const r = validate(m, loadSchema('manifest'));
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.startsWith('/publishes/0/id:')), r.errors.join('\n'));
});

test('unknown top-level key rejected', () => {
  const r = validate({ ...manifest(), extra: 1 }, loadSchema('manifest'));
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.startsWith('/extra:')), r.errors.join('\n'));
});

test('enum enforced on policy', () => {
  const m = manifest();
  m.publishes[0].policy = 'whenever';
  const r = validate(m, loadSchema('manifest'));
  assert.ok(r.errors.some((e) => e.startsWith('/publishes/0/policy:')), r.errors.join('\n'));
  m.publishes[0].policy = 'ack-by-anyone';
  assert.equal(validate(m, loadSchema('manifest')).ok, true);
});

test('missing required field reported', () => {
  const m = manifest();
  delete m.repo.url;
  const r = validate(m, loadSchema('manifest'));
  assert.ok(r.errors.some((e) => e.startsWith('/repo:') && e.includes('url')), r.errors.join('\n'));
});

test('$ref resolves', () => {
  const schema = {
    type: 'object',
    properties: { a: { $ref: '#/$defs/Name' } },
    $defs: { Name: { type: 'string', minLength: 2 } },
  };
  assert.equal(validate({ a: 'ok' }, schema).ok, true);
  const r = validate({ a: 'x' }, schema);
  assert.deepEqual(r.errors.map((e) => e.split(':')[0]), ['/a']);
  assert.equal(validate({ a: 1 }, schema).ok, false);
});

test('cross-file $ref resolves from options.schemas and loadSchema', () => {
  const schema = { type: 'object', properties: { m: { $ref: 'thing.schema.json' } } };
  const schemas = { thing: { type: 'string' } };
  assert.equal(validate({ m: 's' }, schema, { schemas }).ok, true);
  assert.equal(validate({ m: 1 }, schema, { schemas }).ok, false);
  const viaLoad = { $ref: 'config.schema.json' };
  assert.equal(validate({ mapUrl: 'u', repoId: 'r' }, viaLoad).ok, true);
  assert.equal(validate({ mapUrl: 'u' }, viaLoad).ok, false);
});

test('type arrays, const, pattern, integer, array roots', () => {
  assert.equal(validate(null, { type: ['string', 'null'] }).ok, true);
  assert.equal(validate(1, { type: ['string', 'null'] }).ok, false);
  assert.equal(validate(2, { const: 1 }).ok, false);
  assert.equal(validate('abc', { pattern: '^a' }).ok, true);
  assert.equal(validate(1.5, { type: 'integer' }).ok, false);
  assert.equal(validate(2, { type: 'integer' }).ok, true);
  assert.equal(validate([], { type: 'object' }).ok, false);
  const r = validate([1], { type: 'array', items: { type: 'string' } });
  assert.deepEqual(r.errors.map((e) => e.split(':')[0]), ['/0']);
});

test('additionalProperties schema applies to map values', () => {
  const schema = { type: 'object', additionalProperties: { type: 'number' } };
  assert.equal(validate({ a: 1 }, schema).ok, true);
  assert.ok(validate({ a: 'x' }, schema).errors[0].startsWith('/a:'));
});

test('pointer segments are escaped', () => {
  const schema = { type: 'object', additionalProperties: { type: 'number' } };
  assert.ok(validate({ 'a/b': 'x' }, schema).errors[0].startsWith('/a~1b:'));
});

test('every schema file loads', () => {
  const names = readdirSync(new URL('../schema/', import.meta.url))
    .filter((f) => f.endsWith('.schema.json'))
    .map((f) => f.replace('.schema.json', ''))
    .sort();
  assert.deepEqual(names, ['api', 'config', 'glossary', 'manifest', 'repos', 'rules', 'snapshot', 'teams']);
  for (const n of names) assert.equal(typeof loadSchema(n), 'object');
});

test('array-root schemas: repos and teams', () => {
  const repos = loadSchema('repos');
  assert.equal(validate([{ id: 'a', url: 'u', host: 'github' }], repos).ok, true);
  assert.ok(validate([{ id: 'a', url: 'u', host: 'svn' }], repos).errors[0].startsWith('/0/host:'));
  assert.equal(validate({}, repos).ok, false);
  const teams = loadSchema('teams');
  assert.equal(validate([{ id: 't', handle: '@acme/t', members: ['x'] }], teams).ok, true);
  assert.equal(validate([{ id: 't' }], teams).ok, false);
});

test('config, glossary, rules, api schemas', () => {
  assert.equal(validate({ mapUrl: 'u', repoId: 'r', staleDays: 3 }, loadSchema('config')).ok, true);
  assert.equal(validate({ mapUrl: 'u', repoId: 'r', staleDays: 1.5 }, loadSchema('config')).ok, false);
  const g = { concepts: [{ id: 'order', definition: 'd', aliases: [], home: { repo: 'orders-svc', path: 'docs/order.md' } }] };
  assert.equal(validate(g, loadSchema('glossary')).ok, true);
  assert.equal(validate({ concepts: [{ id: 'order' }] }, loadSchema('glossary')).ok, false);
  const rules = {
    canonicalHomes: [{ concept: 'order', paths: ['src/order/**'], repo: 'orders-svc' }],
    policies: [{ contract: 'orders-svc/orders-api', policy: 'free' }],
    duplication: [{ library: 'money', symbols: ['toCents'] }],
  };
  assert.equal(validate(rules, loadSchema('rules')).ok, true);
  assert.equal(validate({ policies: [{ contract: 'a/b', policy: 'nope' }] }, loadSchema('rules')).ok, false);
  const api = { symbols: [{ name: 'toCents', kind: 'function', signature: '(n: number) => number' }] };
  assert.equal(validate(api, loadSchema('api')).ok, true);
  assert.equal(validate({ symbols: [{ name: 'x', kind: 'enum', signature: '' }] }, loadSchema('api')).ok, false);
});

test('snapshot validates nested manifests via cross-file ref', () => {
  const snap = {
    schemaVersion: 1,
    generatedAt: '2026-11-27T00:00:00.000Z',
    repos: { 'orders-svc': manifest() },
    consumerIndex: { 'orders-svc/orders-api': [{ repo: 'web', service: 'web' }] },
    teams: [],
    glossary: { concepts: [] },
    rules: {},
    fetchErrors: [],
  };
  const schema = loadSchema('snapshot');
  assert.deepEqual(validate(snap, schema).errors, []);
  snap.repos['orders-svc'].publishes[0].id = 'Bad';
  const r = validate(snap, schema);
  assert.ok(r.errors.some((e) => e.startsWith('/repos/orders-svc/publishes/0/id:')), r.errors.join('\n'));
});

test('prototype-named keys are treated as ordinary keys', () => {
  const strict = { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: false };
  const r = validate(JSON.parse('{"constructor":1,"toString":2,"valueOf":3}'), strict);
  assert.equal(r.ok, false);
  assert.equal(r.errors.length, 3, r.errors.join('\n'));
  const map = { type: 'object', additionalProperties: { type: 'string' } };
  assert.equal(validate(JSON.parse('{"constructor":1}'), map).ok, false);
  assert.equal(validate({}, { type: 'object', required: ['constructor'] }).ok, false);
  assert.equal(validate({}, { type: 'object', properties: { toString: { type: 'string' } } }).ok, true);
});
