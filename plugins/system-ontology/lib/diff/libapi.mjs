import { cmp } from './openapi.mjs';

const normalize = (sig) => String(sig ?? '').replace(/\s+/g, ' ').trim();

function symbolMap(doc) {
  const map = new Map();
  const symbols = Array.isArray(doc?.symbols) ? doc.symbols : [];
  for (const s of symbols) if (s && typeof s.name === 'string') map.set(s.name, s);
  return map;
}

/** @param {{symbols?: {name: string, kind: string, signature: string}[]}} apiDoc */
export function extractLibApi(apiDoc) {
  return { elements: [...symbolMap(apiDoc).keys()].map((n) => `symbol:${n}`).sort() };
}

/**
 * @param {object} oldDoc
 * @param {object} newDoc
 * @returns {import('./index.mjs').Change[]}
 */
export function diffLibApi(oldDoc, newDoc) {
  const o = symbolMap(oldDoc);
  const n = symbolMap(newDoc);
  const changes = [];
  const push = (name, change, rule, detail) => {
    const element = `symbol:${name}`;
    changes.push({ element, change, rule, detail, affects: [element] });
  };

  for (const [name, before] of o) {
    const after = n.get(name);
    if (!after) {
      push(name, 'breaking', 'removed-symbol', `symbol ${name} removed`);
    } else if (before.kind !== after.kind) {
      push(name, 'breaking', 'signature-changed', `kind of ${name} changed from ${before.kind} to ${after.kind}`);
    } else if (normalize(before.signature) !== normalize(after.signature)) {
      push(name, 'breaking', 'signature-changed', `signature of ${name} changed from "${normalize(before.signature)}" to "${normalize(after.signature)}"`);
    }
  }
  for (const name of n.keys()) if (!o.has(name)) push(name, 'additive', 'added-symbol', `symbol ${name} added`);

  return changes.sort((a, b) => cmp(a.element, b.element) || cmp(a.rule, b.rule));
}

/** @returns {import('./index.mjs').DiffResult} */
export function classifyLibPathEdit() {
  return { classification: 'unknown', changes: [], error: 'no api.json; public path edits are treated as breaking' };
}
