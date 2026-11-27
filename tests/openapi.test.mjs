import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { diffOpenApi, diffSchemaProps } from '../lib/diff/openapi.mjs';
import { rollup } from '../lib/diff/index.mjs';
import { extractOpenApi, loadSpec } from '../lib/extract/openapi.mjs';

const FIXTURE = new URL('./fixtures/org/orders-svc/api/openapi.yaml', import.meta.url);
const load = () => loadSpec(readFileSync(FIXTURE, 'utf8'), 'api/openapi.yaml');
const GET = 'GET /orders/{id}';
const POST = 'POST /orders';

function mutated(fn, base = load()) {
  const next = structuredClone(base);
  fn(next);
  return next;
}
const order = (spec) => spec.components.schemas.Order;
const newOrder = (spec) => spec.components.schemas.NewOrder;
const strip = ({ detail, ...rest }) => rest;

test('extracts operations', () => {
  assert.deepEqual(extractOpenApi(load()).elements, [GET, POST]);
});

test('elementSchemas transitive', () => {
  const { elementSchemas } = extractOpenApi(load());
  assert.deepEqual(elementSchemas[GET], ['Order']);
  assert.deepEqual(elementSchemas[POST], ['NewOrder', 'Order']);
  const nested = mutated((s) => {
    s.components.schemas.Line = { type: 'object', properties: { sku: { type: 'string' } } };
    s.components.schemas.Basket = {
      type: 'object',
      properties: { lines: { type: 'array', items: { $ref: '#/components/schemas/Line' } } },
    };
    order(s).properties.basket = { $ref: '#/components/schemas/Basket' };
  });
  assert.deepEqual(extractOpenApi(nested).elementSchemas[GET], ['Basket', 'Line', 'Order']);
});

test('loadSpec parses JSON by extension and YAML otherwise', () => {
  assert.deepEqual(loadSpec('{"openapi":"3.0.0","paths":{}}', 'api/openapi.json'), { openapi: '3.0.0', paths: {} });
  assert.equal(load().openapi, '3.0.3');
  assert.throws(() => loadSpec('- a\n- b\n', 'x.yaml'), /not an object/);
});

const RULE_CASES = [
  {
    name: 'removed-operation',
    mutate: (s) => { delete s.paths['/orders'].post; },
    expect: [{ rule: 'removed-operation', change: 'breaking', element: POST, affects: [POST] }],
  },
  {
    name: 'added-operation',
    mutate: (s) => { s.paths['/orders'].get = { responses: { 200: { description: 'ok' } } }; },
    expect: [{ rule: 'added-operation', change: 'additive', element: 'GET /orders', affects: ['GET /orders'] }],
  },
  {
    name: 'removed-field',
    mutate: (s) => { delete order(s).properties.currency; },
    expect: [{ rule: 'removed-field', change: 'breaking', element: 'schema:Order.currency', affects: [GET, POST] }],
  },
  {
    name: 'type-changed',
    mutate: (s) => { order(s).properties.total.type = 'string'; },
    expect: [{ rule: 'type-changed', change: 'breaking', element: 'schema:Order.total', affects: [GET, POST] }],
  },
  {
    name: 'added-optional-field',
    mutate: (s) => { order(s).properties.note = { type: 'string' }; },
    expect: [{ rule: 'added-optional-field', change: 'additive', element: 'schema:Order.note', affects: [GET, POST] }],
  },
  {
    name: 'new-required-request-field (request schema)',
    mutate: (s) => {
      newOrder(s).properties.customerId = { type: 'string' };
      newOrder(s).required.push('customerId');
    },
    expect: [{ rule: 'new-required-request-field', change: 'breaking', element: 'schema:NewOrder.customerId', affects: [POST] }],
  },
  {
    name: 'new-required-request-field (response-only schema is additive)',
    mutate: (s) => {
      order(s).properties.createdAt = { type: 'string' };
      order(s).required.push('createdAt');
    },
    expect: [{ rule: 'new-required-request-field', change: 'additive', element: 'schema:Order.createdAt', affects: [GET, POST] }],
  },
  {
    name: 'enum-narrowed',
    mutate: (s) => { order(s).properties.status.enum = ['pending', 'paid']; },
    expect: [{ rule: 'enum-narrowed', change: 'breaking', element: 'schema:Order.status', affects: [GET, POST] }],
  },
  {
    name: 'enum-widened (response schema is breaking)',
    mutate: (s) => { order(s).properties.status.enum.push('cancelled'); },
    expect: [{ rule: 'enum-widened', change: 'breaking', element: 'schema:Order.status', affects: [GET, POST] }],
  },
];

for (const c of RULE_CASES) {
  test(`diff rules: ${c.name}`, () => {
    const changes = diffOpenApi(load(), mutated(c.mutate));
    assert.deepEqual(changes.map(strip), c.expect);
    for (const ch of changes) assert.equal(typeof ch.detail, 'string');
  });
}

test('enum-widened is additive for request-only schemas', () => {
  const withPriority = (values) => mutated((s) => { newOrder(s).properties.priority = { type: 'string', enum: values }; });
  const changes = diffOpenApi(withPriority(['normal']), withPriority(['normal', 'express']));
  assert.deepEqual(changes.map(strip), [
    { rule: 'enum-widened', change: 'additive', element: 'schema:NewOrder.priority', affects: [POST] },
  ]);
});

test('schema reachable from request and response is both: widened enum breaking', () => {
  const shared = (values) => mutated((s) => {
    s.paths['/orders'].post.responses[201].content['application/json'].schema = { $ref: '#/components/schemas/NewOrder' };
    newOrder(s).properties.priority = { type: 'string', enum: values };
  });
  const changes = diffOpenApi(shared(['normal']), shared(['normal', 'express']));
  assert.deepEqual(changes.map((c) => [c.rule, c.change]), [['enum-widened', 'breaking']]);
});

test('added optional field is additive', () => {
  const changes = diffOpenApi(load(), mutated((s) => { newOrder(s).properties.note = { type: 'string' }; }));
  assert.equal(rollup(changes), 'additive');
  assert.deepEqual(changes.map((c) => c.rule), ['added-optional-field']);
});

test('existing optional field turning required is a new required request field', () => {
  const base = mutated((s) => { newOrder(s).properties.note = { type: 'string' }; });
  const next = mutated((s) => { newOrder(s).required.push('note'); }, base);
  assert.deepEqual(diffOpenApi(base, next).map((c) => [c.rule, c.change, c.element]), [
    ['new-required-request-field', 'breaking', 'schema:NewOrder.note'],
  ]);
  const responseOnly = mutated((s) => { order(s).required.push('currency'); });
  assert.deepEqual(diffOpenApi(load(), responseOnly), []);
});

test('nested properties use dotted paths with [] for array items', () => {
  const changes = diffOpenApi(load(), mutated((s) => { delete newOrder(s).properties.items.items.properties.sku; }));
  assert.deepEqual(changes.map((c) => [c.rule, c.element, c.affects]), [
    ['removed-field', 'schema:NewOrder.items[].sku', [POST]],
  ]);
});

test('whole-schema type change uses the bare schema element', () => {
  const changes = diffOpenApi(load(), mutated((s) => { s.components.schemas.Order = { type: 'string' }; }));
  assert.deepEqual(changes.map((c) => [c.rule, c.element]), [['type-changed', 'schema:Order']]);
});

test('parameters are request fields', () => {
  const withParams = (extra, base) => mutated((s) => { s.paths['/orders/{id}'].get.parameters.push(...extra); }, base);
  const rows = (a, b) => diffOpenApi(a, b).map(strip);
  const optional = withParams([{ name: 'expand', in: 'query', schema: { type: 'string' } }]);
  assert.deepEqual(rows(load(), withParams([{ name: 'limit', in: 'query', required: true, schema: { type: 'integer' } }])), [
    { rule: 'new-required-request-field', change: 'breaking', element: `param:${GET}.query.limit`, affects: [GET] },
  ]);
  assert.deepEqual(rows(load(), optional), [
    { rule: 'added-optional-field', change: 'additive', element: `param:${GET}.query.expand`, affects: [GET] },
  ]);
  assert.deepEqual(rows(optional, load()), [
    { rule: 'removed-field', change: 'breaking', element: `param:${GET}.query.expand`, affects: [GET] },
  ]);
  const required = mutated((s) => { s.paths['/orders/{id}'].get.parameters[1].required = true; }, optional);
  assert.deepEqual(rows(optional, required).map((r) => [r.rule, r.change]), [['new-required-request-field', 'breaking']]);
});

test('inline request and response schemas get synthetic names', () => {
  const inline = (extra) => mutated((s) => {
    s.paths['/orders'].post.requestBody.content['application/json'].schema = {
      type: 'object',
      properties: { sku: { type: 'string' }, ...extra },
    };
    s.paths['/orders/{id}'].get.responses[200].content['application/json'].schema = {
      type: 'object',
      properties: { ok: { type: 'boolean' }, ...extra },
    };
  });
  const base = inline({ qty: { type: 'number' } });
  assert.deepEqual(extractOpenApi(base).elementSchemas[POST], ['Order', `${POST}#request`]);
  const changes = diffOpenApi(base, inline({}));
  assert.deepEqual(changes.map((c) => [c.rule, c.element, c.affects]), [
    ['removed-field', `schema:${GET}#response.200.qty`, [GET]],
    ['removed-field', `schema:${POST}#request.qty`, [POST]],
  ]);
});

test('swagger 2 definitions supported', () => {
  const swagger = (mut = () => {}) => {
    const spec = {
      swagger: '2.0',
      paths: {
        '/orders': {
          post: {
            parameters: [{ in: 'body', name: 'body', schema: { $ref: '#/definitions/NewOrder' } }],
            responses: { 201: { schema: { $ref: '#/definitions/Order' } } },
          },
        },
      },
      definitions: {
        NewOrder: { type: 'object', required: ['sku'], properties: { sku: { type: 'string' } } },
        Order: { type: 'object', properties: { id: { type: 'string' } } },
      },
    };
    mut(spec);
    return spec;
  };
  assert.deepEqual(extractOpenApi(swagger()).elementSchemas[POST], ['NewOrder', 'Order']);
  const changes = diffOpenApi(swagger(), swagger((s) => {
    s.definitions.NewOrder.properties.qty = { type: 'number' };
    s.definitions.NewOrder.required.push('qty');
    delete s.definitions.Order.properties.id;
  }));
  assert.deepEqual(changes.map((c) => [c.rule, c.change, c.element]), [
    ['new-required-request-field', 'breaking', 'schema:NewOrder.qty'],
    ['removed-field', 'breaking', 'schema:Order.id'],
  ]);
});

test('recursive schemas terminate', () => {
  const tree = (extra) => mutated((s) => {
    s.components.schemas.Node = { type: 'object', properties: { next: { $ref: '#/components/schemas/Node' }, ...extra } };
    order(s).properties.node = { $ref: '#/components/schemas/Node' };
  });
  assert.deepEqual(extractOpenApi(tree()).elementSchemas[GET], ['Node', 'Order']);
  assert.deepEqual(diffOpenApi(tree(), tree({ v: { type: 'string' } })).map((c) => c.element), ['schema:Node.v']);
});

test('diffSchemaProps works on plain schemas with custom resolvers', () => {
  const oldDefs = { Money: { type: 'object', properties: { amount: { type: 'number' }, currency: { type: 'string' } } } };
  const newDefs = { Money: { type: 'object', properties: { amount: { type: 'string' } } } };
  const lookup = (defs) => (ref) => defs[ref.replace('#/$defs/', '')];
  const schema = { type: 'object', properties: { price: { $ref: '#/$defs/Money' } } };
  const out = diffSchemaProps(schema, schema, {
    direction: 'response',
    resolveOld: lookup(oldDefs),
    resolveNew: lookup(newDefs),
  });
  assert.deepEqual(out.map(strip), [
    { rule: 'type-changed', change: 'breaking', path: 'price.amount' },
    { rule: 'removed-field', change: 'breaking', path: 'price.currency' },
  ]);
});

test('rollup picks the strongest classification', () => {
  assert.equal(rollup([]), 'neutral');
  assert.equal(rollup([{ change: 'neutral' }, { change: 'additive' }]), 'additive');
  assert.equal(rollup([{ change: 'additive' }, { change: 'breaking' }]), 'breaking');
});
