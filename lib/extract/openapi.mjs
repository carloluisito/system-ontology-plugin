import { parseJson, stripBom } from '../json.mjs';
import { parseYaml } from '../yaml.mjs';

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
const SCHEMA_REF = /^#\/(?:components\/schemas|definitions)\/(.+)$/;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const own = (obj, key) => isObject(obj) && Object.prototype.hasOwnProperty.call(obj, key);

export function loadSpec(text, relPath) {
  const spec = /\.json$/i.test(relPath) ? parseJson(text) : parseYaml(stripBom(text));
  if (!isObject(spec)) throw new Error(`${relPath}: OpenAPI document is not an object`);
  return spec;
}

export function unescapePointer(segment) {
  let s = segment;
  try { s = decodeURIComponent(s); } catch { /* keep raw segment */ }
  return s.replace(/~1/g, '/').replace(/~0/g, '~');
}

export function resolvePointer(spec, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return undefined;
  let node = spec;
  for (const seg of ref.slice(2).split('/')) {
    const key = unescapePointer(seg);
    if (!own(node, key)) return undefined;
    node = node[key];
  }
  return node;
}

function schemaRefName(ref) {
  const m = typeof ref === 'string' ? SCHEMA_REF.exec(ref) : null;
  return m ? unescapePointer(m[1]) : null;
}

function deref(spec, node) {
  let cur = node;
  for (let i = 0; i < 20 && isObject(cur) && typeof cur.$ref === 'string'; i++) cur = resolvePointer(spec, cur.$ref);
  return cur;
}

function mediaSchema(content) {
  if (!isObject(content)) return undefined;
  const key = own(content, 'application/json') ? 'application/json' : Object.keys(content).find((k) => isObject(content[k]) && content[k].schema);
  return key && isObject(content[key]) ? content[key].schema : undefined;
}

function operationParams(spec, item, op) {
  const params = new Map();
  for (const list of [item.parameters, op.parameters]) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const p = deref(spec, raw);
      if (isObject(p) && typeof p.name === 'string' && typeof p.in === 'string') params.set(`${p.in}.${p.name}`, p);
    }
  }
  return params;
}

function requestBodyOf(spec, op, params) {
  const body = deref(spec, op.requestBody) ?? [...params.values()].find((p) => p.in === 'body');
  if (!isObject(body)) return { schema: undefined, required: false };
  return { schema: body.in === 'body' ? body.schema : mediaSchema(body.content), required: body.required === true };
}

function responseSchemasOf(spec, op) {
  const out = [];
  if (!isObject(op.responses)) return out;
  for (const status of Object.keys(op.responses).sort()) {
    const res = deref(spec, op.responses[status]);
    if (!isObject(res)) continue;
    const schema = isObject(res.content) ? mediaSchema(res.content) : res.schema;
    if (schema !== undefined) out.push([status, schema]);
  }
  return out;
}

/**
 * Parses an OpenAPI 3.x / Swagger 2 document into operations and named schemas.
 * Inline (non-$ref) request/response schemas are registered under synthetic names
 * `<METHOD> <path>#request` and `<METHOD> <path>#response.<status>`; the raw root schemas are
 * kept per operation as `requestSchema`, `requestRequired` and `responses` (status -> schema).
 */
export function analyzeSpec(spec) {
  const declared = { ...(isObject(spec.definitions) ? spec.definitions : {}), ...(isObject(spec.components?.schemas) ? spec.components.schemas : {}) };
  const schemas = new Map(Object.entries(declared));

  const closure = (node, into) => {
    const walk = (value) => {
      if (Array.isArray(value)) { value.forEach(walk); return; }
      if (!isObject(value)) return;
      if (typeof value.$ref === 'string') {
        const name = schemaRefName(value.$ref);
        if (name !== null && !into.has(name)) {
          into.add(name);
          if (own(declared, name)) walk(declared[name]);
        }
      }
      for (const key of Object.keys(value)) if (key !== '$ref') walk(value[key]);
    };
    walk(node);
  };

  const root = (schema, syntheticName, into) => {
    if (!isObject(schema)) return;
    const direct = schemaRefName(schema.$ref);
    if (direct !== null) { closure(schema, into); return; }
    into.add(syntheticName);
    closure(schema, into);
  };

  const ops = new Map();
  for (const path of Object.keys(isObject(spec.paths) ? spec.paths : {})) {
    const item = spec.paths[path];
    if (!isObject(item)) continue;
    for (const method of METHODS) {
      const op = item[method];
      if (!isObject(op)) continue;
      const element = `${method.toUpperCase()} ${path}`;
      const params = operationParams(spec, item, op);
      const request = new Set();
      const response = new Set();
      const body = requestBodyOf(spec, op, params);
      root(body.schema, `${element}#request`, request);
      for (const p of params.values()) if (p.in !== 'body') closure(p.schema, request);
      const responses = new Map(responseSchemasOf(spec, op));
      for (const [status, schema] of responses) root(schema, `${element}#response.${status}`, response);
      ops.set(element, { params, request, response, requestSchema: body.schema, requestRequired: body.required, responses });
    }
  }

  return { ops, schemas, resolveRef: (ref) => resolvePointer(spec, ref) };
}

export function extractOpenApi(spec) {
  const { ops } = analyzeSpec(spec);
  const elements = [...ops.keys()].sort();
  const elementSchemas = {};
  for (const el of elements) {
    const { request, response } = ops.get(el);
    elementSchemas[el] = [...new Set([...request, ...response])].sort();
  }
  return { elements, elementSchemas };
}
