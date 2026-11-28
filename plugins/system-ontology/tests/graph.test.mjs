import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildConsumerIndex, buildIndex } from '../lib/graph.mjs';
import { loadSchema, validate } from '../lib/schema.mjs';
import { buildFixtureSnapshot, fixtureManifests } from './helpers.mjs';

const repos = (list) => list.map((c) => c.repo);

test('fixture snapshot validates against the snapshot schema', () => {
  const r = validate(buildFixtureSnapshot(), loadSchema('snapshot'));
  assert.deepEqual(r.errors, []);
});

test('consumersOf orders-api', () => {
  const idx = buildIndex(buildFixtureSnapshot());
  assert.deepEqual(repos(idx.consumersOf('orders-svc/orders-api')), ['billing-svc']);
});

test('consumersOf order-events with affected keeps whole-contract consumers', () => {
  const idx = buildIndex(buildFixtureSnapshot());
  assert.deepEqual(repos(idx.consumersOf('orders-svc/order-events', ['event:OrderPlaced'])), ['billing-svc', 'notify-svc']);
  assert.deepEqual(repos(idx.consumersOf('orders-svc/order-events', ['event:Other'])), ['notify-svc']);
});

test('affected narrows', () => {
  const idx = buildIndex(buildFixtureSnapshot());
  assert.deepEqual(idx.consumersOf('orders-svc/orders-api', ['POST /orders']), []);
  assert.deepEqual(repos(idx.consumersOf('orders-svc/orders-api', ['GET /orders/{id}'])), ['billing-svc']);
});

test('consumers carry service, uses and team', () => {
  const idx = buildIndex(buildFixtureSnapshot());
  const [c] = idx.consumersOf('billing-svc/invoice-rpc');
  assert.equal(c.repo, 'notify-svc');
  assert.equal(c.service, 'notify');
  assert.deepEqual(c.uses, ['rpc:InvoiceService.GetInvoice']);
  assert.equal(c.team.id, 'notify');
});

test('former id resolves', () => {
  const snapshot = buildFixtureSnapshot({
    manifests(m) {
      const c = m['orders-svc'].publishes.find((p) => p.id === 'orders-svc/orders-api');
      c.id = 'orders-svc/orders-http';
      c.formerly = ['orders-svc/orders-api'];
    },
  });
  const idx = buildIndex(snapshot);
  assert.deepEqual(repos(idx.consumersOf('orders-svc/orders-http')), ['billing-svc']);
  assert.deepEqual(repos(idx.consumersOf('orders-svc/orders-api')), ['billing-svc']);
  assert.equal(idx.contract('orders-svc/orders-api').contract.id, 'orders-svc/orders-http');
  assert.equal(idx.contract('orders-svc/orders-api').repo, 'orders-svc');
  assert.deepEqual(Object.keys(snapshot.consumerIndex).filter((k) => k.includes('orders-')), [
    'orders-svc/order-events',
    'orders-svc/orders-http',
  ]);
});

test('buildConsumerIndex resolves former ids and omits uses for whole-contract consumers', () => {
  const manifests = fixtureManifests();
  const idx = buildConsumerIndex(manifests);
  assert.deepEqual(idx['orders-svc/order-events'], [
    { repo: 'billing-svc', service: 'billing', uses: ['event:OrderPlaced'] },
    { repo: 'notify-svc', service: 'notify' },
  ]);
});

test('libraries are consumed via dependsOn, by package and by library id', () => {
  const idx = buildIndex(buildFixtureSnapshot());
  const consumers = idx.consumersOf('shared-money/money-api');
  assert.deepEqual(repos(consumers), ['billing-svc', 'orders-svc']);
  assert.deepEqual(consumers.map((c) => c.uses), [undefined, undefined]);
  assert.deepEqual(repos(idx.consumersOf('shared-money/money-api', ['symbol:formatMoney'])), ['billing-svc', 'orders-svc']);

  const byId = fixtureManifests();
  byId['orders-svc'].dependsOn = [{ ecosystem: 'unknown', package: 'whatever', library: 'shared-money', service: 'orders', source: 'manual' }];
  assert.deepEqual(buildConsumerIndex(byId)['shared-money/money-api'].map((e) => e.repo), ['billing-svc', 'orders-svc']);
});

test('library without apiFile or non-matching apiFile yields no consumers', () => {
  const noApi = fixtureManifests();
  delete noApi['shared-money'].libraries[0].apiFile;
  assert.equal(buildConsumerIndex(noApi)['shared-money/money-api'], undefined);

  const otherApi = fixtureManifests();
  otherApi['shared-money'].libraries[0].apiFile = 'other.json';
  assert.equal(buildConsumerIndex(otherApi)['shared-money/money-api'], undefined);
});

test('library consumption supersedes an explicit narrower consume from the same service', () => {
  const m = fixtureManifests();
  m['billing-svc'].consumes.push({ contract: 'shared-money/money-api', service: 'billing', uses: ['symbol:formatMoney'], source: 'manual' });
  const entry = buildConsumerIndex(m)['shared-money/money-api'].find((e) => e.repo === 'billing-svc');
  assert.equal(entry.uses, undefined);
  assert.equal(buildConsumerIndex(m)['shared-money/money-api'].filter((e) => e.repo === 'billing-svc').length, 1);
});

test('teamFor uses service owners, then CODEOWNERS star, matching handles case-insensitively', () => {
  const idx = buildIndex(buildFixtureSnapshot());
  assert.equal(idx.teamFor('billing-svc').handle, '@acme/billing');
  assert.equal(idx.teamFor('billing-svc', 'billing').handle, '@acme/billing');
  assert.equal(idx.teamFor('shared-money').handle, '@acme/platform');
  assert.equal(idx.teamFor('nope-svc'), null);

  const snapshot = buildFixtureSnapshot({
    manifests(m) {
      m['billing-svc'].services[0].owners = ['@ACME/Orders'];
    },
  });
  const i2 = buildIndex(snapshot);
  assert.equal(i2.teamFor('billing-svc', 'billing').id, 'orders');
  assert.equal(i2.teamFor('billing-svc').id, 'billing');
  assert.equal(i2.teamFor('billing-svc', 'unknown-service').id, 'billing');
});

test('teamFor: last CODEOWNERS star entry wins and unmatched handles yield null', () => {
  const snapshot = buildFixtureSnapshot({
    manifests(m) {
      m['billing-svc'].owners = [
        { pattern: '*', owners: ['@acme/orders'] },
        { pattern: 'src/', owners: ['@acme/notify'] },
        { pattern: '*', owners: ['@acme/platform'] },
      ];
      m['notify-svc'].owners = [{ pattern: '*', owners: ['@someone-else'] }];
      m['notify-svc'].services[0].owners = ['@nobody'];
    },
  });
  const idx = buildIndex(snapshot);
  assert.equal(idx.teamFor('billing-svc').id, 'platform');
  assert.equal(idx.teamFor('notify-svc', 'notify'), null);
});

test('contractForSource matches exact repo-relative paths only', () => {
  const idx = buildIndex(buildFixtureSnapshot());
  assert.equal(idx.contractForSource('orders-svc', 'api/openapi.yaml').id, 'orders-svc/orders-api');
  assert.equal(idx.contractForSource('shared-money', 'api.json').id, 'shared-money/money-api');
  assert.equal(idx.contractForSource('orders-svc', 'api/other.yaml'), null);
  assert.equal(idx.contractForSource('billing-svc', 'api/openapi.yaml'), null);
  assert.equal(idx.contractForSource('missing', 'api/openapi.yaml'), null);
});

test('library lookups', () => {
  const idx = buildIndex(buildFixtureSnapshot());
  assert.equal(idx.libraryById('shared-money').apiFile, 'api.json');
  assert.equal(idx.libraryForPackage('maven', 'com.acme:money').id, 'shared-money');
  assert.equal(idx.libraryForPackage('npm', '@acme/money').id, 'shared-money');
  assert.equal(idx.libraryForPackage('npm', 'left-pad'), null);
  assert.equal(idx.libraryRepo('shared-money'), 'shared-money');
  assert.equal(idx.libraryById('nope'), null);
  assert.equal(idx.libraryRepo('nope'), null);
});

test('policyFor: override from rules, then contract policy, then default', () => {
  const plain = buildIndex(buildFixtureSnapshot());
  assert.equal(plain.policyFor('orders-svc/orders-api'), 'breaking-needs-consumer-ack');
  assert.equal(plain.policyFor('unknown/contract'), 'breaking-needs-consumer-ack');

  const withContractPolicy = buildIndex(
    buildFixtureSnapshot({
      manifests(m) {
        m['orders-svc'].publishes[0].policy = 'free';
      },
    }),
  );
  assert.equal(withContractPolicy.policyFor('orders-svc/orders-api'), 'free');

  const overridden = buildIndex(
    buildFixtureSnapshot({
      manifests(m) {
        m['orders-svc'].publishes[0].policy = 'free';
      },
      rules: { policies: [{ contract: 'orders-svc/orders-api', policy: 'breaking-forbidden' }] },
    }),
  );
  assert.equal(overridden.policyFor('orders-svc/orders-api'), 'breaking-forbidden');
  assert.equal(overridden.policyFor('orders-svc/order-events'), 'breaking-needs-consumer-ack');
});

test('policyFor honours overrides and lookups through former ids', () => {
  const idx = buildIndex(
    buildFixtureSnapshot({
      manifests(m) {
        const c = m['orders-svc'].publishes[0];
        c.id = 'orders-svc/orders-http';
        c.formerly = ['orders-svc/orders-api'];
      },
      rules: { policies: [{ contract: 'orders-svc/orders-api', policy: 'ack-by-anyone' }] },
    }),
  );
  assert.equal(idx.policyFor('orders-svc/orders-http'), 'ack-by-anyone');
  assert.equal(idx.policyFor('orders-svc/orders-api'), 'ack-by-anyone');
});

test('user-controlled ids cannot reach the prototype', () => {
  const idx = buildIndex(buildFixtureSnapshot());
  for (const key of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    assert.deepEqual(idx.consumersOf(key), []);
    assert.equal(idx.contract(key), null);
    assert.equal(idx.contractForSource(key, 'api.json'), null);
    assert.equal(idx.teamFor(key), null);
    assert.equal(idx.libraryById(key), null);
    assert.equal(idx.libraryRepo(key), null);
    assert.equal(idx.libraryForPackage(key, key), null);
    assert.equal(idx.policyFor(key), 'breaking-needs-consumer-ack');
  }

  const m = fixtureManifests();
  m['billing-svc'].consumes.push({ contract: '__proto__', service: 'billing', source: 'manual' });
  const index = buildConsumerIndex(m);
  assert.equal(Object.getPrototypeOf(index), Object.prototype);
  assert.equal(Object.hasOwn(index, '__proto__'), true);
  assert.deepEqual(index.__proto__, [{ repo: 'billing-svc', service: 'billing' }]);
});

test('non-object entries in manifest lists are skipped, not fatal', () => {
  const m = fixtureManifests();
  m['billing-svc'].consumes.push(null, 7, 'x');
  m['billing-svc'].dependsOn.push(null);
  m['orders-svc'].publishes.push(null);
  m['shared-money'].libraries.push(null);
  m['shared-money'].libraries[0].packages.push(null);
  m['orders-svc'].owners.push(null);
  const snapshot = { ...buildFixtureSnapshot({ manifests: () => {} }), repos: m, consumerIndex: buildConsumerIndex(m), teams: [null] };
  const idx = buildIndex(snapshot);
  assert.deepEqual(repos(idx.consumersOf('orders-svc/orders-api')), ['billing-svc']);
  assert.equal(idx.contractForSource('orders-svc', 'api/openapi.yaml').id, 'orders-svc/orders-api');
  assert.equal(idx.libraryById('shared-money').id, 'shared-money');
  assert.equal(idx.teamFor('orders-svc'), null);
});

test('a contract id published outside its repo prefix cannot shadow the real publisher', () => {
  const snap = buildFixtureSnapshot({
    manifests: (m) => m['billing-svc'].publishes.push({ id: 'orders-svc/orders-api', kind: 'http', sources: ['copy.yaml'], elements: [], policy: 'free', source: 'manual' }),
  });
  const idx = buildIndex(snap);
  assert.equal(idx.contract('orders-svc/orders-api').repo, 'orders-svc');
  assert.equal(idx.policyFor('orders-svc/orders-api'), 'breaking-needs-consumer-ack');
});
