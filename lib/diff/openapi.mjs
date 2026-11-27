import { analyzeSpec } from '../extract/openapi.mjs';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const own = (obj, key) => isObject(obj) && Object.prototype.hasOwnProperty.call(obj, key);
const refLabel = (ref) => String(ref).split('/').pop();

function flatten(schema, resolve, seen = new Set()) {
  if (!isObject(schema)) return {};
  if (typeof schema.$ref === 'string') {
    if (seen.has(schema.$ref)) return {};
    const target = resolve?.(schema.$ref);
    return target === undefined ? { unresolved: schema.$ref } : flatten(target, resolve, new Set(seen).add(schema.$ref));
  }
  if (!Array.isArray(schema.allOf)) return schema;
  const { allOf, ...rest } = schema;
  const merged = { ...rest, properties: { ...(rest.properties ?? {}) }, required: [...(rest.required ?? [])] };
  for (const member of allOf) {
    const part = flatten(member, resolve, seen);
    Object.assign(merged.properties, part.properties ?? {});
    merged.required.push(...(part.required ?? []));
    for (const key of ['type', 'enum', 'items']) if (merged[key] === undefined && part[key] !== undefined) merged[key] = part[key];
  }
  return merged;
}

function typeOf(s) {
  if (s.type !== undefined) return Array.isArray(s.type) ? [...s.type].sort().join('|') : String(s.type);
  if (isObject(s.properties)) return 'object';
  if (s.items !== undefined) return 'array';
  return undefined;
}

const join = (path, key) => (path ? `${path}.${key}` : key);
const label = (path) => (path === '' ? 'schema' : path);

/**
 * Diffs the properties of two schemas and returns field-level findings.
 * Paths are dotted property paths, with `[]` marking array items; `''` is the schema itself.
 *
 * @param {object} oldSchema
 * @param {object} newSchema
 * @param {Object} opts
 * @param {'request'|'response'|'both'} opts.direction how consumers meet this schema
 * @param {(ref: string) => object|undefined} [opts.resolveOld] resolves `$ref` in the old document
 * @param {(ref: string) => object|undefined} [opts.resolveNew] resolves `$ref` in the new document
 * @param {boolean} [opts.refBoundary] when both sides are `$ref`s, do not descend: the target is diffed on its own
 * @returns {{rule: string, change: 'breaking'|'additive', path: string, detail: string}[]}
 */
export function diffSchemaProps(oldSchema, newSchema, { direction = 'both', resolveOld, resolveNew, refBoundary = false } = {}) {
  const out = [];
  const reqSide = direction !== 'response';
  const resSide = direction !== 'request';
  const active = new Set();

  const emit = (rule, change, path, detail) => out.push({ rule, change, path, detail });

  const walk = (o, n, path) => {
    const oRef = isObject(o) && typeof o.$ref === 'string' ? o.$ref : null;
    const nRef = isObject(n) && typeof n.$ref === 'string' ? n.$ref : null;
    if (refBoundary && oRef && nRef) {
      if (oRef !== nRef) emit('type-changed', 'breaking', path, `${label(path)} now references ${refLabel(nRef)} instead of ${refLabel(oRef)}`);
      return;
    }
    const key = oRef || nRef ? `${oRef}|${nRef}` : null;
    if (key !== null) {
      if (active.has(key)) return;
      active.add(key);
    }
    try {
      compare(flatten(o, resolveOld), flatten(n, resolveNew), path);
    } finally {
      if (key !== null) active.delete(key);
    }
  };

  const compare = (a, b, path) => {
    if (a.unresolved || b.unresolved) return;
    const ta = typeOf(a);
    const tb = typeOf(b);
    if (ta !== undefined && tb !== undefined && ta !== tb) {
      emit('type-changed', 'breaking', path, `${label(path)} type ${ta} -> ${tb}`);
      return;
    }

    if (Array.isArray(a.enum) || Array.isArray(b.enum)) compareEnum(a.enum, b.enum, path);

    const oProps = isObject(a.properties) ? a.properties : {};
    const nProps = isObject(b.properties) ? b.properties : {};
    const oReq = new Set(a.required ?? []);
    const nReq = new Set(b.required ?? []);
    for (const name of Object.keys(oProps).sort()) {
      const p = join(path, name);
      if (!own(nProps, name)) { emit('removed-field', 'breaking', p, `field ${p} removed`); continue; }
      if (reqSide && nReq.has(name) && !oReq.has(name)) emit('new-required-request-field', 'breaking', p, `field ${p} is now required`);
      walk(oProps[name], nProps[name], p);
    }
    for (const name of Object.keys(nProps).sort()) {
      if (own(oProps, name)) continue;
      const p = join(path, name);
      if (!nReq.has(name)) emit('added-optional-field', 'additive', p, `optional field ${p} added`);
      else if (reqSide) emit('new-required-request-field', 'breaking', p, `required field ${p} added to a request schema`);
      else emit('new-required-request-field', 'additive', p, `required field ${p} added to a response-only schema`);
    }

    if (a.items !== undefined && b.items !== undefined) walk(a.items, b.items, `${path}[]`);
  };

  const compareEnum = (oEnum, nEnum, path) => {
    const oSet = Array.isArray(oEnum) ? oEnum.map((v) => JSON.stringify(v)) : null;
    const nSet = Array.isArray(nEnum) ? nEnum.map((v) => JSON.stringify(v)) : null;
    if (oSet === null) { emit('enum-narrowed', 'breaking', path, `${label(path)} is now restricted to an enum`); return; }
    if (nSet === null) {
      emit('enum-widened', resSide ? 'breaking' : 'additive', path, `${label(path)} enum restriction removed`);
      return;
    }
    const removed = oSet.filter((v) => !nSet.includes(v));
    const added = nSet.filter((v) => !oSet.includes(v));
    if (removed.length) emit('enum-narrowed', 'breaking', path, `${label(path)} enum lost ${removed.join(', ')}`);
    if (added.length) emit('enum-widened', resSide ? 'breaking' : 'additive', path, `${label(path)} enum gained ${added.join(', ')}`);
  };

  walk(oldSchema, newSchema, '');
  return out;
}

function schemaElement(name, path) {
  if (path === '') return `schema:${name}`;
  return path.startsWith('[') ? `schema:${name}${path}` : `schema:${name}.${path}`;
}

function diffParams(op, o, n, changes) {
  const affects = [op];
  const keys = new Set([...o.keys(), ...n.keys()]);
  for (const key of [...keys].filter((k) => !k.startsWith('body.'))) {
    const element = `param:${op}.${key}`;
    const before = o.get(key);
    const after = n.get(key);
    const required = (p) => p.required === true || p.in === 'path';
    if (before && !after) {
      changes.push({ element, change: 'breaking', rule: 'removed-field', detail: `parameter ${key} removed`, affects });
    } else if (!before && after) {
      if (required(after)) changes.push({ element, change: 'breaking', rule: 'new-required-request-field', detail: `required parameter ${key} added`, affects });
      else changes.push({ element, change: 'additive', rule: 'added-optional-field', detail: `optional parameter ${key} added`, affects });
    } else if (!required(before) && required(after)) {
      changes.push({ element, change: 'breaking', rule: 'new-required-request-field', detail: `parameter ${key} is now required`, affects });
    }
  }
}

/** @returns {import('./index.mjs').Change[]} */
export function diffOpenApi(oldSpec, newSpec) {
  const o = analyzeSpec(oldSpec);
  const n = analyzeSpec(newSpec);
  const changes = [];

  for (const op of [...o.ops.keys()].sort()) {
    if (!n.ops.has(op)) changes.push({ element: op, change: 'breaking', rule: 'removed-operation', detail: `operation ${op} removed`, affects: [op] });
  }
  for (const op of [...n.ops.keys()].sort()) {
    if (!o.ops.has(op)) changes.push({ element: op, change: 'additive', rule: 'added-operation', detail: `operation ${op} added`, affects: [op] });
  }

  const shared = [...o.ops.keys()].filter((op) => n.ops.has(op)).sort();
  for (const op of shared) diffParams(op, o.ops.get(op).params, n.ops.get(op).params, changes);

  const reach = (name, side) => [...o.ops.values(), ...n.ops.values()].some((op) => op[side].has(name));
  for (const name of [...o.schemas.keys()].filter((k) => n.schemas.has(k)).sort()) {
    const inRequest = reach(name, 'request');
    const inResponse = reach(name, 'response');
    const direction = inRequest && !inResponse ? 'request' : inResponse && !inRequest ? 'response' : 'both';
    const affects = shared.filter((op) => [o, n].some((doc) => {
      const e = doc.ops.get(op);
      return e.request.has(name) || e.response.has(name);
    }));
    const found = diffSchemaProps(o.schemas.get(name), n.schemas.get(name), {
      direction,
      resolveOld: o.resolveRef,
      resolveNew: n.resolveRef,
      refBoundary: true,
    });
    for (const f of found) {
      changes.push({ element: schemaElement(name, f.path), change: f.change, rule: f.rule, detail: f.detail, affects });
    }
  }

  const rank = (c) => (c.change === 'breaking' ? 0 : c.change === 'additive' ? 1 : 2);
  const cmp = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
  return changes.sort((a, b) => cmp(a.element, b.element) || cmp(a.rule, b.rule) || rank(a) - rank(b));
}
