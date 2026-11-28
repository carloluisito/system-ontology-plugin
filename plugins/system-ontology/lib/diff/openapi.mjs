import { analyzeSpec } from '../extract/openapi.mjs';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const own = (obj, key) => isObject(obj) && Object.prototype.hasOwnProperty.call(obj, key);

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

function typeSet(s) {
  if (s.type !== undefined) return new Set((Array.isArray(s.type) ? s.type : [s.type]).map(String));
  if (isObject(s.properties)) return new Set(['object']);
  if (s.items !== undefined) return new Set(['array']);
  return undefined;
}

const typeLabel = (set) => [...set].sort().join('|');
// Every integer is a number, so a `number` slot also accepts what an `integer` slot did.
const accepts = (set, type) => set.has(type) || (type === 'integer' && set.has('number'));
const acceptsAll = (outer, inner) => [...inner].every((t) => accepts(outer, t));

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
 * @param {boolean} [opts.refBoundary] skip a property whose `$ref` is identical on both sides (its target is diffed on its own); differing refs are still compared structurally
 * @returns {{rule: string, change: 'breaking'|'additive'|'neutral', path: string, detail: string}[]}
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
    if (refBoundary && oRef && oRef === nRef) return;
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
    const ta = typeSet(a);
    const tb = typeSet(b);
    if (ta !== undefined && tb !== undefined && typeLabel(ta) !== typeLabel(tb)) {
      const detail = `${label(path)} type ${typeLabel(ta)} -> ${typeLabel(tb)}`;
      // A request schema may accept more than before; a response schema may promise less.
      if (!resSide && acceptsAll(tb, ta)) emit('type-widened', 'additive', path, detail);
      else if (!reqSide && acceptsAll(ta, tb)) emit('type-narrowed', 'neutral', path, detail);
      else {
        emit('type-changed', 'breaking', path, detail);
        return;
      }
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

export function withPath(prefix, path) {
  if (path === '') return prefix;
  return path.startsWith('[') ? `${prefix}${path}` : `${prefix}.${path}`;
}
export const schemaElement = (name, path) => withPath(`schema:${name}`, path);

const normalizeOp = (op) => op.replace(/{[^}]*}/g, '{}');
const paramSchema = (p) => p.schema ?? (p.type !== undefined ? { type: p.type, enum: p.enum, items: p.items } : undefined);
export const cmp = (x, y) => (x < y ? -1 : x > y ? 1 : 0);

// Path parameters pair by position so renaming a template variable is not a removal.
function pairingKeys(opElement, params) {
  const vars = [...opElement.matchAll(/{([^}]*)}/g)].map((m) => m[1]);
  const keyed = new Map();
  for (const [key, param] of params) {
    if (param.in === 'body') continue;
    const index = param.in === 'path' ? vars.indexOf(param.name) : -1;
    keyed.set(index >= 0 ? `path.#${index}` : key, { key, param });
  }
  return keyed;
}

function diffParams(oEl, nEl, o, n, oDoc, nDoc, changes) {
  const op = nEl;
  const affects = [op];
  const oKeyed = pairingKeys(oEl, o);
  const nKeyed = pairingKeys(nEl, n);
  for (const pairKey of [...new Set([...oKeyed.keys(), ...nKeyed.keys()])].sort()) {
    const before = oKeyed.get(pairKey)?.param;
    const after = nKeyed.get(pairKey)?.param;
    const key = (nKeyed.get(pairKey) ?? oKeyed.get(pairKey)).key;
    const element = `param:${op}.${key}`;
    const required = (p) => p.required === true || p.in === 'path';
    if (before && !after) {
      changes.push({ element, change: 'breaking', rule: 'removed-field', detail: `parameter ${key} removed`, affects });
      continue;
    }
    if (!before && after) {
      if (required(after)) changes.push({ element, change: 'breaking', rule: 'new-required-request-field', detail: `required parameter ${key} added`, affects });
      else changes.push({ element, change: 'additive', rule: 'added-optional-field', detail: `optional parameter ${key} added`, affects });
      continue;
    }
    if (!required(before) && required(after)) {
      changes.push({ element, change: 'breaking', rule: 'new-required-request-field', detail: `parameter ${key} is now required`, affects });
    }
    const oSchema = paramSchema(before);
    const nSchema = paramSchema(after);
    if (oSchema && nSchema) {
      const found = diffSchemaProps(oSchema, nSchema, { direction: 'request', resolveOld: oDoc.resolveRef, resolveNew: nDoc.resolveRef, refBoundary: true });
      for (const f of found) changes.push({ element: withPath(element, f.path), change: f.change, rule: f.rule, detail: f.detail, affects });
    }
  }
}

function diffRoot(name, oSchema, nSchema, direction, oDoc, nDoc, affects, changes, { oRequired = false, nRequired = false } = {}) {
  const element = schemaElement(name, '');
  if (oSchema === undefined && nSchema === undefined) return;
  if (oSchema !== undefined && nSchema === undefined) {
    changes.push({ element, change: 'breaking', rule: 'removed-field', detail: `${name} removed`, affects });
    return;
  }
  if (oSchema === undefined) {
    if (direction === 'request' && nRequired) changes.push({ element, change: 'breaking', rule: 'new-required-request-field', detail: `required ${name} added`, affects });
    else changes.push({ element, change: 'additive', rule: 'added-optional-field', detail: `${name} added`, affects });
    return;
  }
  if (direction === 'request' && !oRequired && nRequired) {
    changes.push({ element, change: 'breaking', rule: 'new-required-request-field', detail: `${name} is now required`, affects });
  }
  const found = diffSchemaProps(oSchema, nSchema, { direction, resolveOld: oDoc.resolveRef, resolveNew: nDoc.resolveRef, refBoundary: true });
  for (const f of found) changes.push({ element: schemaElement(name, f.path), change: f.change, rule: f.rule, detail: f.detail, affects });
}

/** @returns {import('./index.mjs').Change[]} */
export function diffOpenApi(oldSpec, newSpec) {
  const o = analyzeSpec(oldSpec);
  const n = analyzeSpec(newSpec);
  const changes = [];

  const oByKey = new Map([...o.ops.keys()].map((op) => [normalizeOp(op), op]));
  const nByKey = new Map([...n.ops.keys()].map((op) => [normalizeOp(op), op]));

  for (const [key, op] of [...oByKey].sort((a, b) => cmp(a[1], b[1]))) {
    if (!nByKey.has(key)) changes.push({ element: op, change: 'breaking', rule: 'removed-operation', detail: `operation ${op} removed`, affects: [op] });
  }
  for (const [key, op] of [...nByKey].sort((a, b) => cmp(a[1], b[1]))) {
    if (!oByKey.has(key)) changes.push({ element: op, change: 'additive', rule: 'added-operation', detail: `operation ${op} added`, affects: [op] });
  }

  const shared = [...nByKey].filter(([key]) => oByKey.has(key)).map(([key, nEl]) => ({ oEl: oByKey.get(key), nEl })).sort((a, b) => cmp(a.nEl, b.nEl));
  for (const { oEl, nEl } of shared) {
    const oOp = o.ops.get(oEl);
    const nOp = n.ops.get(nEl);
    diffParams(oEl, nEl, oOp.params, nOp.params, o, n, changes);
    diffRoot(`${nEl}#request`, oOp.requestSchema, nOp.requestSchema, 'request', o, n, [nEl], changes, {
      oRequired: oOp.requestRequired,
      nRequired: nOp.requestRequired,
    });
    const statuses = new Set([...oOp.responses.keys(), ...nOp.responses.keys()]);
    for (const status of [...statuses].sort()) {
      diffRoot(`${nEl}#response.${status}`, oOp.responses.get(status), nOp.responses.get(status), 'response', o, n, [nEl], changes);
    }
  }

  const reach = (name, side) => [...o.ops.values(), ...n.ops.values()].some((op) => op[side].has(name));
  for (const name of [...o.schemas.keys()].filter((k) => n.schemas.has(k)).sort()) {
    const inRequest = reach(name, 'request');
    const inResponse = reach(name, 'response');
    const direction = inRequest && !inResponse ? 'request' : inResponse && !inRequest ? 'response' : 'both';
    const affects = shared
      .filter(({ oEl, nEl }) => o.ops.get(oEl).request.has(name) || o.ops.get(oEl).response.has(name) || n.ops.get(nEl).request.has(name) || n.ops.get(nEl).response.has(name))
      .map(({ nEl }) => nEl);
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
  return changes.sort((a, b) => cmp(a.element, b.element) || cmp(a.rule, b.rule) || rank(a) - rank(b));
}
