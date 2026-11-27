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
