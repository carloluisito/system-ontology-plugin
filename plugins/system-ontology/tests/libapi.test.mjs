import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { classifyLibPathEdit, diffLibApi, extractLibApi } from '../lib/diff/libapi.mjs';
import { loadSchema, validate } from '../lib/schema.mjs';

const api = () => JSON.parse(readFileSync(new URL('./fixtures/org/shared-money/api.json', import.meta.url), 'utf8'));
const withSymbols = (fn) => {
  const doc = api();
  fn(doc.symbols);
  return doc;
};

test('fixture api.json validates and extracts elements', () => {
  assert.deepEqual(validate(api(), loadSchema('api')), { ok: true, errors: [] });
  assert.deepEqual(extractLibApi(api()), { elements: ['symbol:formatMoney', 'symbol:parseMoney'] });
});

test('removed symbol breaking', () => {
  const next = withSymbols((s) => s.splice(1, 1));
  assert.deepEqual(diffLibApi(api(), next), [
    { element: 'symbol:parseMoney', change: 'breaking', rule: 'removed-symbol', detail: 'symbol parseMoney removed', affects: ['symbol:parseMoney'] },
  ]);
});

test('signature change breaking', () => {
  const next = withSymbols((s) => { s[0].signature = 'formatMoney(amount: number): string'; });
  const changes = diffLibApi(api(), next);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].change, 'breaking');
  assert.equal(changes[0].rule, 'signature-changed');
  assert.deepEqual(changes[0].affects, ['symbol:formatMoney']);
});

test('kind change is a breaking signature-changed', () => {
  const next = withSymbols((s) => { s[1].kind = 'const'; });
  const changes = diffLibApi(api(), next);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].change, 'breaking');
  assert.equal(changes[0].rule, 'signature-changed');
  assert.match(changes[0].detail, /kind of parseMoney changed from function to const/);
});

test('whitespace-only signature change neutral', () => {
  const next = withSymbols((s) => { s[0].signature = '  formatMoney(amount:  number,\n   currency: string):\tstring '; });
  assert.deepEqual(diffLibApi(api(), next), []);
});

test('added symbol additive', () => {
  const next = withSymbols((s) => s.push({ name: 'Money', kind: 'type', signature: 'interface Money' }));
  assert.deepEqual(diffLibApi(api(), next), [
    { element: 'symbol:Money', change: 'additive', rule: 'added-symbol', detail: 'symbol Money added', affects: ['symbol:Money'] },
  ]);
});

test('prototype-named symbols are matched safely', () => {
  const doc = (kind) => ({ symbols: [{ name: '__proto__', kind, signature: 'x' }, { name: 'constructor', kind, signature: 'y' }] });
  assert.deepEqual(diffLibApi({ symbols: [] }, doc('const')).map((c) => c.element), ['symbol:__proto__', 'symbol:constructor']);
  assert.deepEqual(diffLibApi(doc('const'), doc('const')), []);
  assert.deepEqual(diffLibApi(doc('const'), { symbols: [] }).map((c) => c.rule), ['removed-symbol', 'removed-symbol']);
});

test('changes are sorted deterministically', () => {
  const next = withSymbols((s) => {
    s.reverse();
    s[0].signature = 'parseMoney(text: string, strict: boolean): Money';
    s.push({ name: 'Zed', kind: 'const', signature: 'number' }, { name: 'Alpha', kind: 'const', signature: 'number' });
  });
  assert.deepEqual(diffLibApi(api(), next).map((c) => c.element), ['symbol:Alpha', 'symbol:Zed', 'symbol:parseMoney']);
});

test('no api.json → unknown', () => {
  assert.deepEqual(classifyLibPathEdit(), {
    classification: 'unknown',
    changes: [],
    error: 'no api.json; public path edits are treated as breaking',
  });
});
