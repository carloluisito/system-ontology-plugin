import { collectEvents } from '../extract/jsonschema.mjs';
import { cmp, diffSchemaProps, schemaElement } from './openapi.mjs';

const changeElement = (name, path) => (path === '' ? `event:${name}` : schemaElement(name, path));

const isStandalone = (doc) => doc !== null && typeof doc === 'object' && doc.asyncapi === undefined;

/**
 * Diffs events between two standalone JSON Schema or AsyncAPI documents.
 * `relPath` names a standalone schema that has no `title`.
 * @returns {import('./index.mjs').Change[]}
 */
export function diffEventSchemas(oldDoc, newDoc, relPath) {
  const o = collectEvents(oldDoc, relPath);
  const n = collectEvents(newDoc, relPath);
  if (isStandalone(oldDoc) && isStandalone(newDoc) && o.size === 1 && n.size === 1) {
    const [oldName] = o.keys();
    const [newName] = n.keys();
    if (oldName !== newName) {
      o.set(newName, o.get(oldName));
      o.delete(oldName);
    }
  }
  const changes = [];

  for (const name of [...new Set([...o.keys(), ...n.keys()])].sort()) {
    const element = `event:${name}`;
    const before = o.get(name);
    const after = n.get(name);
    if (before && !after) {
      changes.push({ element, change: 'breaking', rule: 'removed-event', detail: `event ${name} removed`, affects: [element] });
      continue;
    }
    if (!before && after) {
      changes.push({ element, change: 'additive', rule: 'added-event', detail: `event ${name} added`, affects: [element] });
      continue;
    }
    if (before.payload === undefined && after.payload === undefined) continue;
    if (after.payload === undefined) {
      changes.push({ element, change: 'breaking', rule: 'removed-field', detail: `payload of ${name} removed`, affects: [element] });
      continue;
    }
    if (before.payload === undefined) {
      changes.push({ element, change: 'additive', rule: 'added-optional-field', detail: `payload of ${name} added`, affects: [element] });
      continue;
    }
    const found = diffSchemaProps(before.payload, after.payload, {
      direction: 'response',
      resolveOld: before.resolveRef,
      resolveNew: after.resolveRef,
    });
    for (const f of found) {
      changes.push({ element: changeElement(name, f.path), change: f.change, rule: f.rule, detail: f.detail, affects: [element] });
    }
  }

  const rank = (c) => (c.change === 'breaking' ? 0 : c.change === 'additive' ? 1 : 2);
  return changes.sort((a, b) => cmp(a.element, b.element) || cmp(a.rule, b.rule) || rank(a) - rank(b));
}
