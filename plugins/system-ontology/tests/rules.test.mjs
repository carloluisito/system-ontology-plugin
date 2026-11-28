import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildIndex } from '../lib/graph.mjs';
import { declaredNames, extractDeclarations, isTestPath, matchMeaning, newDeclarations, terms } from '../lib/meaning.mjs';
import { canonicalHomeFor, duplicationFor } from '../lib/rules.mjs';
import { buildFixtureSnapshot } from './helpers.mjs';

function ctxFor(repoId, options) {
  const snapshot = buildFixtureSnapshot(options);
  return { repoId, snapshot, index: buildIndex(snapshot) };
}

test('canonical home for orders-svc src/money/format.ts is shared-money', () => {
  const home = canonicalHomeFor('orders-svc', 'src/money/format.ts', ctxFor('orders-svc'));
  assert.equal(home.repo, 'shared-money');
  assert.equal(home.repoPath, 'src/');
  assert.equal(home.concept, 'money');
  assert.deepEqual(home.rule.paths, ['**/money/**']);
});

test('no canonical home inside shared-money itself, nor for unrelated paths', () => {
  assert.equal(canonicalHomeFor('shared-money', 'src/money/format.ts', ctxFor('shared-money')), null);
  assert.equal(canonicalHomeFor('orders-svc', 'src/orders/handler.ts', ctxFor('orders-svc')), null);
});

test('canonical home skips a rule owned by the same repo and takes the next match', () => {
  const rules = {
    canonicalHomes: [
      { paths: ['**/money/**'], repo: 'orders-svc' },
      { paths: ['**/money/**'], repo: 'shared-money', concept: 'money' },
    ],
  };
  const home = canonicalHomeFor('orders-svc', 'src/money/a.ts', ctxFor('orders-svc', { rules }));
  assert.equal(home.repo, 'shared-money');
  assert.equal(home.repoPath, '');
});

test('duplicationFor matches path and fileName patterns of libraries owned elsewhere', () => {
  const rules = {
    duplication: [{ library: 'shared-money', paths: ['src/currency/**'], fileNames: ['money*.ts'] }],
  };
  const ctx = ctxFor('orders-svc', { rules });
  assert.deepEqual(duplicationFor('orders-svc', 'src/currency/x.ts', ctx), { library: 'shared-money', matched: 'path' });
  assert.deepEqual(duplicationFor('orders-svc', 'lib/moneyFormat.ts', ctx), { library: 'shared-money', matched: 'fileName' });
  assert.equal(duplicationFor('orders-svc', 'lib/other.ts', ctx), null);
  assert.equal(duplicationFor('shared-money', 'src/currency/x.ts', ctxFor('shared-money', { rules })), null);
});

test('extractDeclarations table', () => {
  const cases = [
    ['a.ts', 'export function formatX() {}\nexport default class Foo {}\nconst bar = 1;\nlet baz;\nexport const qux = () => {};\ninterface IThing {}\nexport type Id = string;\nexport async function load() {}\n  const inner = 2;', ['formatX', 'Foo', 'bar', 'baz', 'qux', 'IThing', 'Id', 'load', 'a']],
    ['a.py', 'def pay():\n    pass\nclass Ledger:\n    def method(self): pass\nasync def go(): pass', ['pay', 'Ledger', 'go', 'a']],
    ['svc.go', 'package x\nfunc Charge() {}\nfunc (s *S) Method() {}\ntype Invoice struct{}', ['Charge', 'Invoice', 'svc']],
    ['Foo.java', 'package a;\npublic final class Foo {}\ninterface Bar {}\npublic record Baz(int a) {}', ['Foo', 'Bar', 'Baz']],
    ['x.kt', 'data class User(val a: Int)\nfun helper() {}\nfun String.shout() {}', ['User', 'helper', 'shout', 'x']],
    ['Y.cs', 'namespace N {\n    public class Widget {}\n    internal interface IWidget {}\n}', ['Widget', 'IWidget', 'Y']],
    ['lib.rs', 'pub fn run() {}\nstruct Cfg;\npub enum Mode {}\npub trait Shape {}\nasync fn tick() {}', ['run', 'Cfg', 'Mode', 'Shape', 'tick', 'lib']],
  ];
  for (const [file, content, expected] of cases) {
    assert.deepEqual(extractDeclarations(content, file).sort(), [...expected].sort(), file);
  }
});

test('extractDeclarations ignores comment lines; unknown extensions yield only the stem', () => {
  assert.deepEqual(extractDeclarations('// function nope() {}\n/* class Nope {} */\n * class Nope2 {}\nfunction yes() {}', 'src/m.js').sort(), ['m', 'yes']);
  assert.deepEqual(extractDeclarations('# def nope():\ndef yes(): pass', 'm.py').sort(), ['m', 'yes']);
  assert.deepEqual(extractDeclarations('function x() {}', 'README.md'), ['README']);
});

test('extractDeclarations handles CRLF', () => {
  assert.deepEqual(extractDeclarations('function a() {}\r\nclass B {}\r\n', 'x.js').sort(), ['B', 'a', 'x']);
});

test('newDeclarations only returns added names', () => {
  const oldC = 'export function a() {}\nexport function b() {}';
  const newC = 'export function a() {}\nexport function b() {}\nexport function c() {}';
  assert.deepEqual(newDeclarations(oldC, newC, 'x.ts'), ['c']);
  assert.deepEqual(newDeclarations(null, newC, 'x.ts').sort(), ['a', 'b', 'c', 'x']);
  assert.deepEqual(newDeclarations(newC, newC, 'x.ts'), []);
});

test('terms splits, lowercases, and singularizes', () => {
  assert.deepEqual(terms('currencyUtils'), ['currency', 'util']);
  assert.deepEqual(terms('priceTag'), ['price', 'tag']);
  assert.deepEqual(terms('HTTPServer_v2'), ['http', 'server', 'v2']);
  assert.deepEqual(terms('order-items'), ['order', 'item']);
  assert.deepEqual(terms('currencies'), ['currency']);
  assert.deepEqual(terms('bus'), ['bus']);
});

test('formatMoney symbol matched', () => {
  const m = matchMeaning('orders-svc', ['formatMoney'], ctxFor('orders-svc'));
  const sym = m.find((x) => x.kind === 'symbol');
  assert.equal(sym.id, 'formatMoney');
  assert.equal(sym.via, 'symbol:formatMoney');
  assert.equal(sym.home.repo, 'shared-money');
});

test('symbol matches inside the owning repo are ignored', () => {
  assert.deepEqual(matchMeaning('shared-money', ['formatMoney'], ctxFor('shared-money')), []);
});

test('duplication symbols match too', () => {
  const rules = { duplication: [{ library: 'shared-money', symbols: ['roundCents'] }] };
  const m = matchMeaning('orders-svc', ['roundCents'], ctxFor('orders-svc', { rules }));
  assert.deepEqual(m.map((x) => [x.kind, x.id, x.via]), [['symbol', 'roundCents', 'symbol:roundCents']]);
});

test('currencyUtils matches concept money via currency', () => {
  const m = matchMeaning('orders-svc', ['currencyUtils'], ctxFor('orders-svc'));
  assert.deepEqual(m, [{ kind: 'concept', id: 'money', home: { repo: 'shared-money', path: 'src/' }, via: 'alias:currency in currencyUtils' }]);
});

test('concept id and alias terms match whole terms only', () => {
  const ctx = ctxFor('orders-svc');
  assert.equal(matchMeaning('orders-svc', ['MoneyBag'], ctx)[0].via, 'id:money in MoneyBag');
  assert.equal(matchMeaning('orders-svc', ['priceTag'], ctx)[0].via, 'alias:price in priceTag');
  assert.deepEqual(matchMeaning('orders-svc', ['moneyness', 'currencyx', 'amountish'], ctx), []);
});

test('concept matches are skipped when the concept lives in this repo', () => {
  assert.deepEqual(matchMeaning('shared-money', ['currencyUtils'], ctxFor('shared-money')), []);
});

test('generic and short terms never match', () => {
  const glossary = {
    concepts: [{ id: 'util', definition: 'd', aliases: ['data', 'ab'], home: { repo: 'shared-money', path: 'src/' } }],
  };
  assert.deepEqual(matchMeaning('orders-svc', ['utilHelper', 'dataModel', 'abThing', 'ab'], ctxFor('orders-svc', { glossary })), []);
});

test('multi-word aliases need the whole phrase', () => {
  const glossary = {
    concepts: [{ id: 'invoice', definition: 'd', aliases: ['price tag'], home: { repo: 'shared-money', path: 'src/' } }],
  };
  const ctx = ctxFor('orders-svc', { glossary });
  assert.deepEqual(matchMeaning('orders-svc', ['tagCloud', 'priceList'], ctx), []);
  assert.equal(matchMeaning('orders-svc', ['priceTagView'], ctx)[0].via, 'alias:price tag in priceTagView');
});

test('concept without home falls back to canonicalHomes, else is skipped', () => {
  const glossary = {
    concepts: [
      { id: 'money', definition: 'd', aliases: [] },
      { id: 'tax', definition: 'd', aliases: [] },
    ],
  };
  const m = matchMeaning('orders-svc', ['moneyThing', 'taxThing'], ctxFor('orders-svc', { glossary }));
  assert.deepEqual(m.map((x) => [x.id, x.home]), [['money', { repo: 'shared-money', path: 'src/' }]]);
});

test('unrelated names match nothing', () => {
  assert.deepEqual(matchMeaning('orders-svc', ['OrderController', 'orderService', 'index'], ctxFor('orders-svc')), []);
});

test('results are deduped by kind and id, and sorted', () => {
  const m = matchMeaning('orders-svc', ['priceTag', 'currencyUtils', 'parseMoney', 'formatMoney'], ctxFor('orders-svc'));
  assert.deepEqual(m.map((x) => `${x.kind}:${x.id}`), ['concept:money', 'symbol:formatMoney', 'symbol:parseMoney']);
  assert.equal(m[0].via, 'alias:currency in currencyUtils');
});

test('declaredNames excludes the file stem; extractDeclarations adds it', () => {
  assert.deepEqual(declaredNames('export function a() {}', 'src/currency.ts'), ['a']);
  assert.deepEqual(declaredNames('', 'src/currency.ts'), []);
  assert.deepEqual(extractDeclarations('export function a() {}', 'src/currency.ts'), ['a', 'currency']);
});

test('isTestPath recognises test, spec, fixture and mock locations', () => {
  for (const p of ['money.test.ts', 'src/a.spec.js', 'src/__tests__/a.ts', 'tests/money.ts', 'pkg/test/a.go', 'a/fixtures/b.ts', 'src/__mocks__/m.ts', 'Tests/A.cs']) {
    assert.equal(isTestPath(p), true, p);
  }
  for (const p of ['src/money.ts', 'src/latest/a.ts', 'src/contest.ts', 'src/testing.ts', 'src/test.ts']) {
    assert.equal(isTestPath(p), false, p);
  }
});

test('symbolOnly names match library symbols exactly but never concepts', () => {
  const ctx = ctxFor('orders-svc');
  assert.deepEqual(matchMeaning('orders-svc', ['currency', 'priceTotal'], ctx, { symbolOnly: ['currency', 'priceTotal'] }), []);
  const [sym] = matchMeaning('orders-svc', ['formatMoney'], ctx, { symbolOnly: ['formatMoney'] });
  assert.equal(sym.kind, 'symbol');
  assert.deepEqual(matchMeaning('orders-svc', ['priceTotal'], ctx).map((m) => m.id), ['money']);
});

test('declaredNames needs a separator after function and reads const enums by their name', () => {
  assert.deepEqual(declaredNames('functionality(1);\nfunctionFoo();', 'src/a.ts'), []);
  assert.deepEqual(declaredNames('function foo() {}\nfunction* gen() {}\nfunction *star() {}\nexport async function   spaced() {}', 'src/a.ts'), ['foo', 'gen', 'star', 'spaced']);
  assert.deepEqual(declaredNames('export const enum Currency { A }\nconst enumValues = [];', 'src/a.ts'), ['Currency', 'enumValues']);
});
