import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { diffEventSchemas } from '../lib/diff/jsonschema.mjs';
import { rollup } from '../lib/diff/index.mjs';
import { extractEvents } from '../lib/extract/jsonschema.mjs';
import { loadSpec } from '../lib/extract/openapi.mjs';

const read = (rel, relPath) => loadSpec(readFileSync(new URL(rel, import.meta.url), 'utf8'), relPath);
const loadSchema = () => read('./fixtures/org/orders-svc/events/order-placed.schema.json', 'events/order-placed.schema.json');
const loadAsync = () => read('./fixtures/asyncapi/sample.yaml', 'sample.yaml');
const mutated = (fn, base) => {
  const next = structuredClone(base);
  fn(next);
  return next;
};
const strip = ({ detail, ...rest }) => rest;
const EVENT = 'event:OrderPlaced';

test('standalone schema -> event:OrderPlaced', () => {
  const { elements, elementSchemas } = extractEvents(loadSchema(), 'events/order-placed.schema.json');
  assert.deepEqual(elements, [EVENT]);
  assert.deepEqual(elementSchemas, { [EVENT]: ['OrderPlaced'] });
});

test('standalone schema without title uses PascalCased file stem', () => {
  const { title, ...untitled } = loadSchema();
  assert.deepEqual(extractEvents(untitled, 'events/order-placed.schema.json').elements, ['event:OrderPlaced']);
  assert.deepEqual(extractEvents(untitled, 'events\\order_shipped.json').elements, ['event:OrderShipped']);
});

test('asyncapi messages extracted', () => {
  const { elements } = extractEvents(loadAsync(), 'sample.yaml');
  assert.deepEqual(elements, ['event:OrderDelivered', 'event:OrderPlaced', 'event:OrderShipped']);
});

test('asyncapi 3 channel messages extracted, name field beats key', () => {
  const doc = {
    asyncapi: '3.0.0',
    channels: {
      orders: {
        messages: {
          placed: { name: 'OrderPlaced', payload: { type: 'object' } },
          refunded: { payload: { type: 'object' } },
          shipped: { $ref: '#/components/messages/OrderShipped' },
          titled: { title: 'Ignored', payload: { type: 'object' } },
        },
      },
    },
    components: { messages: { OrderShipped: { payload: { type: 'object' } }, Cancelled: { payload: { type: 'object' } } } },
  };
  assert.deepEqual(extractEvents(doc, 'a.yaml').elements, ['event:Cancelled', 'event:OrderPlaced', 'event:OrderShipped', 'event:refunded', 'event:titled']);
});

test('asyncapi 3 channel refs resolve', () => {
  const doc = {
    asyncapi: '3.0.0',
    channels: { orders: { $ref: '#/components/channels/orders' } },
    components: { channels: { orders: { messages: { placed: { payload: { type: 'object' } } } } } },
  };
  assert.deepEqual(extractEvents(doc, 'a.yaml').elements, ['event:placed']);
});

test('removed property in event is breaking', () => {
  const next = mutated((s) => { delete s.properties.currency; }, loadSchema());
  const changes = diffEventSchemas(loadSchema(), next);
  assert.deepEqual(changes.map(strip), [
    { element: 'schema:OrderPlaced.currency', change: 'breaking', rule: 'removed-field', affects: [EVENT] },
  ]);
  assert.equal(rollup(changes), 'breaking');
});

test('new required property in event is additive', () => {
  const next = mutated((s) => {
    s.properties.channel = { type: 'string' };
    s.required.push('channel');
  }, loadSchema());
  const changes = diffEventSchemas(loadSchema(), next);
  assert.deepEqual(changes.map(strip), [
    { element: 'schema:OrderPlaced.channel', change: 'additive', rule: 'new-required-request-field', affects: [EVENT] },
  ]);
});

test('optional property added is additive; type change is breaking', () => {
  const added = mutated((s) => { s.properties.note = { type: 'string' }; }, loadSchema());
  assert.equal(rollup(diffEventSchemas(loadSchema(), added)), 'additive');
  const retyped = mutated((s) => { s.properties.total = { type: 'string' }; }, loadSchema());
  assert.deepEqual(diffEventSchemas(loadSchema(), retyped).map(strip), [
    { element: 'schema:OrderPlaced.total', change: 'breaking', rule: 'type-changed', affects: [EVENT] },
  ]);
});

test('identical documents produce no changes', () => {
  assert.deepEqual(diffEventSchemas(loadSchema(), loadSchema()), []);
  assert.deepEqual(diffEventSchemas(loadAsync(), loadAsync()), []);
});

test('removed and added events', () => {
  const next = mutated((d) => {
    delete d.components.messages.OrderShipped;
    d.channels['orders/shipped'].publish.message.oneOf.shift();
    d.components.messages.OrderCancelled = { payload: { type: 'object' } };
  }, loadAsync());
  assert.deepEqual(diffEventSchemas(loadAsync(), next).map(strip), [
    { element: 'event:OrderCancelled', change: 'additive', rule: 'added-event', affects: ['event:OrderCancelled'] },
    { element: 'event:OrderShipped', change: 'breaking', rule: 'removed-event', affects: ['event:OrderShipped'] },
  ]);
});

test('retitling a standalone schema pairs old and new and diffs under the new name', () => {
  const retitled = mutated((s) => { s.title = 'OrderCreated'; }, loadSchema());
  assert.deepEqual(diffEventSchemas(loadSchema(), retitled), []);
  const changed = mutated((s) => { s.title = 'OrderCreated'; delete s.properties.currency; }, loadSchema());
  assert.deepEqual(diffEventSchemas(loadSchema(), changed).map(strip), [
    { element: 'schema:OrderCreated.currency', change: 'breaking', rule: 'removed-field', affects: ['event:OrderCreated'] },
  ]);
});

test('self-referencing oneOf message does not recurse forever', () => {
  const doc = {
    asyncapi: '2.6.0',
    components: { messages: { A: { oneOf: [{ $ref: '#/components/messages/A' }, { name: 'B', payload: { type: 'object' } }] } } },
  };
  assert.deepEqual(extractEvents(doc, 'a.yaml').elements, ['event:B']);
  const selfRef = { asyncapi: '2.6.0', components: { messages: { Loop: { $ref: '#/components/messages/Loop' } } } };
  assert.deepEqual(extractEvents(selfRef, 'a.yaml').elements, []);
});

test('percent-encoded message refs resolve to the same event as the key', () => {
  const doc = {
    asyncapi: '2.6.0',
    channels: { c: { publish: { message: { $ref: '#/components/messages/Order%20Placed' } } } },
    components: { messages: { 'Order Placed': { payload: { type: 'object' } } } },
  };
  assert.deepEqual(extractEvents(doc, 'a.yaml').elements, ['event:Order Placed']);
});

test('asyncapi payload changes descend through $ref to components.schemas', () => {
  const next = mutated((d) => {
    const payload = d.components.schemas.OrderPlacedPayload;
    delete payload.properties.total;
    delete payload.properties.lines.items.properties.sku;
  }, loadAsync());
  assert.deepEqual(diffEventSchemas(loadAsync(), next).map(strip), [
    { element: 'schema:OrderPlaced.lines[].sku', change: 'breaking', rule: 'removed-field', affects: ['event:OrderPlaced'] },
    { element: 'schema:OrderPlaced.total', change: 'breaking', rule: 'removed-field', affects: ['event:OrderPlaced'] },
  ]);
});

test('inline asyncapi payload: new required property is additive', () => {
  const next = mutated((d) => {
    const payload = d.components.messages.OrderShipped.payload;
    payload.properties.trackingId = { type: 'string' };
    payload.required.push('trackingId');
  }, loadAsync());
  assert.deepEqual(diffEventSchemas(loadAsync(), next).map(strip), [
    { element: 'schema:OrderShipped.trackingId', change: 'additive', rule: 'new-required-request-field', affects: ['event:OrderShipped'] },
  ]);
});

test('standalone schema $defs refs resolve within the document', () => {
  const doc = (extra) => ({
    title: 'Evt',
    type: 'object',
    properties: { money: { $ref: '#/$defs/Money' } },
    $defs: { Money: { type: 'object', properties: { amount: { type: 'number' }, ...extra } } },
  });
  assert.deepEqual(diffEventSchemas(doc({ currency: { type: 'string' } }), doc({})).map(strip), [
    { element: 'schema:Evt.money.currency', change: 'breaking', rule: 'removed-field', affects: ['event:Evt'] },
  ]);
});

test('enum widening in an event is breaking for consumers', () => {
  const base = { title: 'S', type: 'object', properties: { status: { type: 'string', enum: ['a', 'b'] } } };
  const next = mutated((s) => { s.properties.status.enum.push('c'); }, base);
  assert.deepEqual(diffEventSchemas(base, next).map(strip), [
    { element: 'schema:S.status', change: 'breaking', rule: 'enum-widened', affects: ['event:S'] },
  ]);
});

test('asyncapi 2 inline message without name falls back to title', () => {
  const doc = { asyncapi: '2.6.0', channels: { a: { subscribe: { message: { title: 'Pinged', payload: { type: 'object' } } } } } };
  assert.deepEqual(extractEvents(doc, 'a.yaml').elements, ['event:Pinged']);
});
