import { resolvePointer, unescapePointer } from './openapi.mjs';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const MESSAGE_REF = /^#\/components\/messages\/(.+)$/;

function pascalCase(text) {
  return text
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join('');
}

function stemOf(relPath) {
  const base = String(relPath ?? '').split(/[\\/]/).pop().replace(/\.(json|ya?ml)$/i, '').replace(/\.schema$/i, '');
  return pascalCase(base);
}

function messageEntries(doc) {
  const entries = [];
  const deref = (node) => {
    let cur = node;
    let key = null;
    for (let i = 0; i < 20 && isObject(cur) && typeof cur.$ref === 'string'; i++) {
      const m = MESSAGE_REF.exec(cur.$ref);
      if (m) key = unescapePointer(m[1]);
      cur = resolvePointer(doc, cur.$ref);
    }
    return { node: isObject(cur) && typeof cur.$ref === 'string' ? undefined : cur, key };
  };
  const seen = new Set();
  const add = (raw, fallbackKey) => {
    const { node, key } = deref(raw);
    if (!isObject(node) || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node.oneOf)) {
      for (const member of node.oneOf) add(member, null);
      return;
    }
    entries.push({ message: node, key: key ?? fallbackKey });
  };

  if (isObject(doc.components?.messages)) {
    for (const key of Object.keys(doc.components.messages)) add(doc.components.messages[key], key);
  }
  if (isObject(doc.channels)) {
    for (const channelKey of Object.keys(doc.channels)) {
      const channel = deref(doc.channels[channelKey]).node;
      if (!isObject(channel)) continue;
      for (const op of ['publish', 'subscribe']) if (isObject(channel[op])) add(channel[op].message, null);
      if (isObject(channel.messages)) {
        for (const key of Object.keys(channel.messages)) add(channel.messages[key], key);
      }
    }
  }
  return entries;
}

function payloadOf(message) {
  const p = message.payload;
  return isObject(p) && p.schemaFormat !== undefined && p.schema !== undefined ? p.schema : p;
}

/**
 * Collects events from a standalone JSON Schema or an AsyncAPI 2.x/3.x document.
 * @returns {Map<string, {payload: object|undefined, resolveRef: (ref: string) => object|undefined}>}
 */
export function collectEvents(doc, relPath) {
  const events = new Map();
  if (!isObject(doc)) return events;
  const resolveRef = (ref) => resolvePointer(doc, ref);
  if (doc.asyncapi !== undefined) {
    for (const { message, key } of messageEntries(doc)) {
      const name = [message.name, key, message.title].find((v) => typeof v === 'string' && v !== '');
      if (name !== undefined && !events.has(name)) events.set(name, { payload: payloadOf(message), resolveRef });
    }
    return events;
  }
  const name = typeof doc.title === 'string' && doc.title !== '' ? doc.title : stemOf(relPath) || 'Event';
  events.set(name, { payload: doc, resolveRef });
  return events;
}

export function extractEvents(doc, relPath) {
  const elements = [];
  const elementSchemas = {};
  for (const name of [...collectEvents(doc, relPath).keys()].sort()) {
    const element = `event:${name}`;
    elements.push(element);
    elementSchemas[element] = [name];
  }
  return { elements, elementSchemas };
}
