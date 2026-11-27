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

const getResponse = (s) => s.paths['/orders/{id}'].get.responses[200].content['application/json'];
const postBody = (s) => s.paths['/orders'].post.requestBody;
const summary = (changes) => changes.map((c) => [c.rule, c.change, c.element, c.affects]);

test('operation root: response ref swapped to a different schema is compared structurally', () => {
  const withInvoice = (mut = () => {}) => mutated((s) => {
    s.components.schemas.Invoice = { type: 'object', required: ['id'], properties: { id: { type: 'string' }, lines: { type: 'array' } } };
    mut(s);
  });
  const changes = diffOpenApi(withInvoice(), withInvoice((s) => { getResponse(s).schema = { $ref: '#/components/schemas/Invoice' }; }));
  assert.ok(changes.length > 0);
  assert.ok(changes.every((c) => c.element.startsWith(`schema:${GET}#response.200.`) && c.affects.length === 1 && c.affects[0] === GET));
  assert.ok(changes.some((c) => c.rule === 'removed-field' && c.element.endsWith('.total')));
  assert.equal(rollup(changes), 'breaking');
});

test('operation root: request body swapped to an inline schema', () => {
  const changes = diffOpenApi(load(), mutated((s) => {
    postBody(s).content['application/json'].schema = { type: 'object', required: ['zzz'], properties: { zzz: { type: 'string' } } };
  }));
  assert.deepEqual(summary(changes), [
    ['removed-field', 'breaking', `schema:${POST}#request.items`, [POST]],
    ['new-required-request-field', 'breaking', `schema:${POST}#request.zzz`, [POST]],
  ]);
});

test('operation root: request body removed is breaking, newly required body is breaking', () => {
  assert.deepEqual(summary(diffOpenApi(load(), mutated((s) => { delete postBody(s).content; delete postBody(s).required; delete s.paths['/orders'].post.requestBody; }))), [
    ['removed-field', 'breaking', `schema:${POST}#request`, [POST]],
  ]);
  const optional = mutated((s) => { postBody(s).required = false; });
  assert.deepEqual(summary(diffOpenApi(optional, load())), [
    ['new-required-request-field', 'breaking', `schema:${POST}#request`, [POST]],
  ]);
  const without = mutated((s) => { delete s.paths['/orders'].post.requestBody; });
  assert.deepEqual(summary(diffOpenApi(without, load())), [
    ['new-required-request-field', 'breaking', `schema:${POST}#request`, [POST]],
  ]);
});

test('operation root: response status removed or added', () => {
  const changes = diffOpenApi(load(), mutated((s) => {
    const get = s.paths['/orders/{id}'].get;
    get.responses[204] = { description: 'No content' };
    delete get.responses[200];
  }));
  assert.deepEqual(summary(changes), [['removed-field', 'breaking', `schema:${GET}#response.200`, [GET]]]);
  const added = diffOpenApi(mutated((s) => { delete s.paths['/orders/{id}'].get.responses[200]; }), load());
  assert.deepEqual(summary(added), [['added-optional-field', 'additive', `schema:${GET}#response.200`, [GET]]]);
});

test('renaming a schema (refs updated) still reports field changes through the operation', () => {
  const renamed = mutated((s) => {
    s.components.schemas.Order2 = s.components.schemas.Order;
    delete s.components.schemas.Order;
    delete s.components.schemas.Order2.properties.currency;
    getResponse(s).schema = { $ref: '#/components/schemas/Order2' };
    s.paths['/orders'].post.responses[201].content['application/json'].schema = { $ref: '#/components/schemas/Order2' };
  });
  assert.deepEqual(summary(diffOpenApi(load(), renamed)), [
    ['removed-field', 'breaking', `schema:${GET}#response.200.currency`, [GET]],
    ['removed-field', 'breaking', `schema:${POST}#response.201.currency`, [POST]],
  ]);
});

test('identical refs are not double reported through the operation', () => {
  const changes = diffOpenApi(load(), mutated((s) => { delete order(s).properties.currency; }));
  assert.deepEqual(changes.map((c) => c.element), ['schema:Order.currency']);
});

test('different but structurally identical refs are not a change', () => {
  const withMoney = (name) => mutated((s) => {
    s.components.schemas.Money = { type: 'object', properties: { amount: { type: 'number' } } };
    s.components.schemas.MoneyV2 = { type: 'object', properties: { amount: { type: 'number' } } };
    order(s).properties.price = { $ref: `#/components/schemas/${name}` };
  });
  assert.deepEqual(diffOpenApi(withMoney('Money'), withMoney('MoneyV2')), []);
  const changed = mutated((s) => { delete s.components.schemas.MoneyV2.properties.amount; }, withMoney('MoneyV2'));
  assert.deepEqual(summary(diffOpenApi(withMoney('Money'), changed)).map((r) => r.slice(0, 3)), [
    ['removed-field', 'breaking', 'schema:MoneyV2.amount'],
    ['removed-field', 'breaking', 'schema:Order.price.amount'],
  ]);
});

test('parameter schema changes are diffed as request changes', () => {
  const typed = (type) => mutated((s) => { s.paths['/orders/{id}'].get.parameters[0].schema.type = type; });
  assert.deepEqual(summary(diffOpenApi(load(), typed('integer'))), [
    ['type-changed', 'breaking', `param:${GET}.path.id`, [GET]],
  ]);
  const enumed = (values) => mutated((s) => { s.paths['/orders/{id}'].get.parameters[0].schema.enum = values; });
  assert.deepEqual(summary(diffOpenApi(enumed(['a', 'b']), enumed(['a']))).map((r) => r.slice(0, 3)), [
    ['enum-narrowed', 'breaking', `param:${GET}.path.id`],
  ]);
});

test('renaming a path template variable keeps the operation', () => {
  const renamed = mutated((s) => {
    s.paths['/orders/{orderId}'] = s.paths['/orders/{id}'];
    delete s.paths['/orders/{id}'];
    s.paths['/orders/{orderId}'].get.parameters[0].name = 'orderId';
  });
  assert.deepEqual(diffOpenApi(load(), renamed), []);
  assert.deepEqual(extractOpenApi(renamed).elements, ['GET /orders/{orderId}', POST]);
  const alsoChanged = mutated((s) => { delete order(s).properties.currency; }, renamed);
  assert.deepEqual(summary(diffOpenApi(load(), alsoChanged)), [
    ['removed-field', 'breaking', 'schema:Order.currency', ['GET /orders/{orderId}', POST]],
  ]);
});

const typeFinding = (oldType, newType, direction) =>
  diffSchemaProps({ type: 'object', properties: { v: { type: oldType } } }, { type: 'object', properties: { v: { type: newType } } }, { direction }).map(({ rule, change }) => [rule, change]);

test('a request-only type array gaining null widens input and is additive', () => {
  const spec = mutated((s) => { newOrder(s).properties.items.items.properties.sku.type = ['string', 'null']; });
  const changes = diffOpenApi(load(), spec);
  assert.deepEqual(changes.map(strip), [{ element: 'schema:NewOrder.items[].sku', change: 'additive', rule: 'type-widened', affects: [POST] }]);
  assert.equal(rollup(changes), 'additive');
  assert.deepEqual(typeFinding(['string'], ['null', 'string'], 'response'), [['type-changed', 'breaking']]);
  assert.deepEqual(typeFinding('string', ['string', 'null'], 'both'), [['type-changed', 'breaking']]);
});

test('number -> integer is compatible in a response and breaking in a request', () => {
  assert.deepEqual(typeFinding('number', 'integer', 'response'), [['type-narrowed', 'neutral']]);
  assert.deepEqual(typeFinding('number', 'integer', 'request'), [['type-changed', 'breaking']]);
  assert.deepEqual(typeFinding('number', 'integer', 'both'), [['type-changed', 'breaking']]);
  assert.deepEqual(typeFinding('integer', 'number', 'request'), [['type-widened', 'additive']]);
  assert.deepEqual(typeFinding('integer', 'number', 'response'), [['type-changed', 'breaking']]);
  assert.equal(rollup(typeFinding('number', 'integer', 'response').map(([rule, change]) => ({ rule, change }))), 'neutral');
});

test('a compatible type change still diffs the nested schema', () => {
  const o = { type: 'object', properties: { v: { type: 'object', properties: { a: { type: 'string' } } } } };
  const n = { type: 'object', properties: { v: { type: ['object', 'null'], properties: {} } } };
  assert.deepEqual(diffSchemaProps(o, n, { direction: 'request' }).map((f) => [f.rule, f.change, f.path]), [['type-widened', 'additive', 'v'], ['removed-field', 'breaking', 'v.a']]);
});

test('response enum widening stays breaking', () => {
  const o = { type: 'string', enum: ['a'] };
  assert.deepEqual(diffSchemaProps(o, { type: 'string', enum: ['a', 'b'] }, { direction: 'response' }).map((f) => [f.rule, f.change]), [['enum-widened', 'breaking']]);
});
