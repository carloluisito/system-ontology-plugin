import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson } from './json.mjs';

const SCHEMA_DIR = join(dirname(dirname(fileURLToPath(import.meta.url))), 'schema');

export function loadSchema(name) {
  return readJson(join(SCHEMA_DIR, `${name}.schema.json`));
}

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function matchesType(value, type) {
  if (type === 'integer') return Number.isInteger(value);
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  return typeOf(value) === type;
}

function escapeSegment(seg) {
  return String(seg).replace(/~/g, '~0').replace(/\//g, '~1');
}

function resolveRef(ref, ctx) {
  if (ref.startsWith('#')) {
    let node = ctx.root;
    for (const raw of ref.slice(1).split('/').filter(Boolean)) {
      node = node?.[raw.replace(/~1/g, '/').replace(/~0/g, '~')];
    }
    if (node === undefined) throw new Error(`unresolvable $ref ${ref}`);
    return { schema: node, root: ctx.root };
  }
  const name = ref.replace(/\.schema\.json$/, '');
  const root = ctx.schemas[name] ?? loadSchema(name);
  return { schema: root, root };
}

function check(value, schema, ptr, ctx) {
  if (schema.$ref !== undefined) {
    const { schema: target, root } = resolveRef(schema.$ref, ctx);
    check(value, target, ptr, { ...ctx, root });
    return;
  }
  const fail = (msg) => ctx.errors.push(`${ptr || '/'}: ${msg}`);

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matchesType(value, t))) {
      fail(`expected ${types.join(' or ')}, got ${typeOf(value)}`);
      return;
    }
  }
  if ('const' in schema && value !== schema.const) fail(`must equal ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(value)) fail(`must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(', ')}`);

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) fail(`must be at least ${schema.minLength} characters`);
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) fail(`must match ${schema.pattern}`);
  }

  if (Array.isArray(value) && schema.items) {
    value.forEach((item, i) => check(item, schema.items, `${ptr}/${i}`, ctx));
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) fail(`missing required property '${key}'`);
    }
    const props = schema.properties ?? {};
    for (const [key, sub] of Object.entries(props)) {
      if (Object.hasOwn(value, key)) check(value[key], sub, `${ptr}/${escapeSegment(key)}`, ctx);
    }
    const extra = schema.additionalProperties;
    if (extra !== undefined && extra !== true) {
      for (const key of Object.keys(value)) {
        if (Object.hasOwn(props, key)) continue;
        const childPtr = `${ptr}/${escapeSegment(key)}`;
        if (extra === false) ctx.errors.push(`${childPtr}: unexpected property '${key}'`);
        else check(value[key], extra, childPtr, ctx);
      }
    }
  }
}

export function validate(doc, schema, { schemas = {} } = {}) {
  const errors = [];
  check(doc, schema, '', { root: schema, schemas, errors });
  return { ok: errors.length === 0, errors };
}
