import { loadSpec } from '../extract/openapi.mjs';
import { parseProto } from '../extract/proto.mjs';
import { parseJson } from '../json.mjs';
import { diffEventSchemas } from './jsonschema.mjs';
import { diffLibApi } from './libapi.mjs';
import { diffOpenApi } from './openapi.mjs';
import { diffProto } from './proto.mjs';

/**
 * @typedef {Object} Change
 * @property {string} element
 * @property {'breaking'|'additive'|'neutral'} change
 * @property {string} rule
 * @property {string} detail
 * @property {string[]} affects Consumer-facing elements (operations, rpcs, events, symbols) impacted.
 */

/**
 * @typedef {Object} DiffResult
 * @property {'breaking'|'additive'|'neutral'|'unknown'} classification
 * @property {Change[]} changes
 * @property {string} [error]
 */

/** @param {{change: string}[]} changes */
export function rollup(changes) {
  if (changes.some((c) => c.change === 'breaking')) return 'breaking';
  if (changes.some((c) => c.change === 'additive')) return 'additive';
  return 'neutral';
}

const KINDS = {
  http: { parse: (text, relPath) => loadSpec(text, relPath), empty: () => ({}), diff: (o, n) => diffOpenApi(o, n) },
  grpc: { parse: (text) => parseProto(text), empty: () => parseProto(''), diff: (o, n) => diffProto(o, n) },
  event: {
    parse: (text, relPath) => loadSpec(text, relPath),
    empty: () => ({ asyncapi: '3.0.0' }),
    diff: (o, n, relPath) => diffEventSchemas(o, n, relPath),
  },
  'lib-api': { parse: parseJson, empty: () => ({ symbols: [] }), diff: (o, n) => diffLibApi(o, n) },
};

const unknown = (error) => ({ classification: 'unknown', changes: [], error });

/**
 * Diffs one contract source file. A null `oldText` is a new file and a null `newText` a deleted one;
 * both diff against an empty document. An unparseable new text is `unknown`; an unparseable old text
 * diffs against empty and sets `error`.
 * @param {{kind: string}} contract
 * @param {{oldText: string|null, newText: string|null, relPath: string}} source
 * @returns {DiffResult}
 */
export function diffContract(contract, { oldText, newText, relPath }) {
  const kind = KINDS[contract?.kind];
  if (!kind) return unknown(`unsupported contract kind '${contract?.kind}'`);

  let newDoc;
  try {
    newDoc = newText == null ? kind.empty() : kind.parse(newText, relPath);
  } catch (err) {
    return unknown(`${relPath} could not be parsed: ${err.message}`);
  }

  let oldDoc;
  let error;
  try {
    oldDoc = oldText == null ? kind.empty() : kind.parse(oldText, relPath);
  } catch (err) {
    oldDoc = kind.empty();
    error = `previous version of ${relPath} could not be parsed: ${err.message}`;
  }

  let changes;
  try {
    changes = kind.diff(oldDoc, newDoc, relPath);
  } catch (err) {
    return unknown(`diff of ${relPath} failed: ${err.message}`);
  }
  const result = { classification: rollup(changes), changes };
  if (error) result.error = error;
  return result;
}
