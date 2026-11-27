import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasAck, recordAck } from './acks.mjs';
import { loadContext } from './cache.mjs';
import { CONFIG_REL } from './config.mjs';
import { impactForFile } from './impact.mjs';
import { declaredNames, fileStem, isGenericName, isTestPath, matchMeaning } from './meaning.mjs';
import { toPosix, toRepoRelative } from './paths.mjs';
import { recordPending } from './pending.mjs';
import { where } from './where.mjs';

const PLUGIN_ROOT = toPosix(dirname(dirname(fileURLToPath(import.meta.url))));
const GUARDED_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const NO_MAP_MESSAGE = 'system-ontology: no cached system map; edit not checked. Run /system-ontology:init or check .ontology/config.json';
const ALLOW = { decision: 'allow' };

const toCrlf = (text) => text.replace(/\r?\n/g, '\r\n');

function replaceIn(text, from, to, all) {
  const at = text.indexOf(from);
  if (at === -1) return null;
  if (all) return text.split(from).join(to);
  return text.slice(0, at) + to + text.slice(at + from.length);
}

function applyOne(text, edit) {
  const { old_string: from, new_string: to, replace_all: all } = edit ?? {};
  if (typeof from !== 'string' || typeof to !== 'string') return null;
  if (from === '') return text === '' ? to : null;
  const direct = replaceIn(text, from, to, all === true);
  if (direct !== null || !text.includes('\r\n')) return direct;
  return replaceIn(text, toCrlf(from), toCrlf(to), all === true);
}

/**
 * `newText` is null when the result cannot be computed (an `old_string` that is not in the file, or a
 * notebook edit); the tool itself will fail or the caller falls back to path rules.
 * @param {string} toolName
 * @param {object} toolInput
 * @param {string|null} currentText On-disk content, null when the file does not exist.
 * @returns {{newText: string|null, isNewFile: boolean}}
 */
export function applyEdit(toolName, toolInput, currentText) {
  const isNewFile = currentText === null;
  const base = currentText ?? '';
  const input = toolInput ?? {};
  switch (toolName) {
    case 'Write':
      return { newText: typeof input.content === 'string' ? input.content : null, isNewFile };
    case 'Edit':
      return { newText: applyOne(base, input), isNewFile };
    case 'MultiEdit': {
      if (!Array.isArray(input.edits)) return { newText: null, isNewFile };
      let text = base;
      for (const edit of input.edits) {
        text = applyOne(text, edit);
        if (text === null) break;
      }
      return { newText: text, isNewFile };
    }
    default:
      return { newText: null, isNewFile };
  }
}

function readCurrent(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  }
}

const quote = (arg) => `"${arg.replace(/(["\\$`])/g, '\\$1')}"`;
const shellArg = (arg) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : quote(arg));

// The Bash tool runs in the session's cwd, which may not be the repo that owns the edited file.
function cliCommand(ctx, sessionCwd, sub, arg) {
  const command = `node ${quote(`${PLUGIN_ROOT}/bin/ontology.mjs`)} ${sub} ${shellArg(arg)}`;
  return toRepoRelative(ctx.repoRoot, sessionCwd) === '' ? command : `cd ${quote(toPosix(ctx.repoRoot))} && ${command}`;
}

const location = (repo, path) => (path ? `${repo}/${String(path).replace(/^\/+/, '')}` : repo);
const consumerLabel = (c) => (c.team ? `${c.repo} (${c.team})` : c.repo);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function contractDecision(ctx, report, relPath, command, texts) {
  const { contractId, classification, policy, consumers } = report;
  const blocking = (classification === 'breaking' || classification === 'unknown') && consumers.length > 0 && policy !== 'free';
  if (!blocking) {
    if (classification === 'neutral') return ALLOW;
    return { decision: 'allow', message: `system-ontology: edit to ${contractId} is ${classification} (policy ${policy}, ${plural(consumers.length, 'consumer')})` };
  }
  if (hasAck(ctx.repoRoot, relPath, 'impact')) {
    return { decision: 'allow', message: `system-ontology: edit to ${contractId} is ${classification}; impact already reviewed (${plural(consumers.length, 'consumer')})` };
  }
  try {
    recordPending(ctx.repoRoot, relPath, texts.currentText, texts.newText);
  } catch {}
  return {
    decision: 'deny',
    reason: `system-ontology: this edit is a ${classification} change to contract ${contractId} (policy ${policy}). Consumers: ${consumers.map(consumerLabel).join(', ')}. Run \`${command('impact', relPath)}\` (or /system-ontology:impact), then /system-ontology:plan, before retrying.`,
  };
}

function pathRuleDecision(ctx, relPath, command) {
  const home = where(ctx, relPath, { asPath: true });
  if (!home || hasAck(ctx.repoRoot, relPath, 'where')) return null;
  return {
    decision: 'deny',
    reason: `system-ontology: ${home.reason}; its canonical home is ${location(home.repo, home.path)}. Run \`${command('where', `./${relPath}`)}\` (or /system-ontology:where) to confirm, then move the change there or retry if it belongs here.`,
  };
}

function meaningDecision(ctx, relPath, names, symbolOnly) {
  const matches = matchMeaning(ctx.repoId, names, ctx, { symbolOnly }).filter((m) => !hasAck(ctx.repoRoot, relPath, `meaning:${m.kind}:${m.id}`));
  if (!matches.length) return null;
  // Soft block: recording before denying lets the retry through, so the agent pays one detour per match.
  for (const m of matches) recordAck(ctx.repoRoot, relPath, `meaning:${m.kind}:${m.id}`);
  const [first, ...rest] = matches;
  const others = rest.length ? ` Also matches: ${rest.map((m) => `${m.kind} ${m.id} (${location(m.home.repo, m.home.path)})`).join(', ')}.` : '';
  return {
    decision: 'deny',
    reason: `system-ontology: ${relPath} looks like ${first.kind} ${first.id} (${first.via}) whose home is ${location(first.home.repo, first.home.path)}.${others} Run /system-ontology:where. If it belongs here, retry and say why in your reply.`,
  };
}

function withStaleNote(ctx, result) {
  if (!ctx.stale) return result;
  const note = ctx.ageDays === null ? ' (system map has no valid timestamp)' : ` (system map is ${plural(ctx.ageDays, 'day')} old)`;
  return result.decision === 'deny' ? { ...result, reason: result.reason + note } : { ...result, ...(result.message && { message: result.message + note }) };
}

function check(ctx, relPath, sessionCwd, edit, currentText) {
  const command = (sub, arg) => cliCommand(ctx, sessionCwd, sub, arg);
  const { newText, isNewFile } = edit;

  if (newText !== null) {
    const report = impactForFile(ctx, relPath, { oldText: currentText, newText });
    if (report) return contractDecision(ctx, report, relPath, command, { currentText, newText });
  }

  const pathRule = pathRuleDecision(ctx, relPath, command);
  if (pathRule) return pathRule;

  if (newText !== null && !isTestPath(relPath)) {
    const now = declaredNames(newText, relPath);
    const before = new Set(isNewFile ? [] : declaredNames(currentText, relPath));
    const names = now.filter((n) => !before.has(n));
    // A new file's name is weak evidence: it may match a shared symbol exactly, never a glossary concept.
    const stem = isNewFile && !now.includes(fileStem(relPath)) && !isGenericName(fileStem(relPath)) ? fileStem(relPath) : null;
    if (stem) names.push(stem);
    if (names.length) return meaningDecision(ctx, relPath, names, stem ? [stem] : []) ?? ALLOW;
  }
  return ALLOW;
}

/**
 * @param {{tool_name?: string, tool_input?: object, cwd?: string}} hookInput Claude Code PreToolUse payload.
 * @returns {{decision: 'allow'|'deny', reason?: string, message?: string}}
 */
export function evaluateGuard(hookInput, { loadContextFn = loadContext } = {}) {
  const tool = hookInput?.tool_name;
  if (!GUARDED_TOOLS.has(tool)) return ALLOW;
  const input = hookInput.tool_input ?? {};
  const target = tool === 'NotebookEdit' ? input.notebook_path : input.file_path;
  if (typeof target !== 'string' || !target) return ALLOW;

  const sessionCwd = typeof hookInput.cwd === 'string' && hookInput.cwd ? hookInput.cwd : process.cwd();
  const file = resolve(sessionCwd, target);
  // The session may be editing a sibling repo, so the repo comes from the file, not from the session cwd.
  const ctx = loadContextFn(dirname(file));
  if (!ctx) return ALLOW;
  const relPath = toRepoRelative(ctx.repoRoot, file);
  if (!relPath) return ALLOW;
  if (!ctx.config) return { decision: 'allow', message: `system-ontology: ${ctx.warnings[0] ?? `${CONFIG_REL} is unusable`}; edit not checked` };
  if (!ctx.snapshot) return { decision: 'allow', message: NO_MAP_MESSAGE };

  const currentText = readCurrent(file);
  const edit = applyEdit(tool, input, currentText);
  if (edit.newText === null && tool !== 'NotebookEdit') return ALLOW;
  return withStaleNote(ctx, check(ctx, relPath, sessionCwd, edit, currentText));
}
