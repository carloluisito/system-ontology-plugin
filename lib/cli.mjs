import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordAck } from './acks.mjs';
import { aggregate } from './aggregate.mjs';
import { ask } from './ask.mjs';
import { loadContext, syncMap } from './cache.mjs';
import { driftBetween, extractRepo } from './extract/index.mjs';
import { readJson, stableJson, writeJsonStable } from './json.mjs';
import { hostFor } from './hosts/index.mjs';
import { CONFIG_REL } from './config.mjs';
import { impactForContract, impactForFile, impactForWorkingTree } from './impact.mjs';
import { findRepoRoot, toRepoRelative } from './paths.mjs';
import { loadSchema, validate } from './schema.mjs';
import { isPathQuery, where } from './where.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST_REL = '.ontology/manifest.json';

function pluginVersion() {
  return JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8')).version;
}

class UsageError extends Error {}

function parseFlags(args, { booleans, values = [] }) {
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const [name, inline] = args[i].split(/=(.*)/s);
    if (booleans.includes(name)) {
      if (inline !== undefined) throw new UsageError(`${name} does not take a value`);
      flags[name] = true;
    }
    else if (values.includes(name)) {
      const value = inline ?? args[++i];
      if (value === undefined) throw new UsageError(`${name} needs a value`);
      flags[name] = value;
    } else throw new UsageError(`unknown option '${args[i]}'`);
  }
  return flags;
}

function loadLibraries(path, cwd) {
  const doc = readJson(resolve(cwd, path));
  const list = Array.isArray(doc) ? doc : doc?.libraries;
  const ok = Array.isArray(list) && list.every((l) => l && typeof l.id === 'string' && Array.isArray(l.packages));
  if (!ok) throw new UsageError(`${path}: expected an array of libraries (or an object with a 'libraries' array)`);
  return list;
}

// Returns an error string rather than throwing so `check` can report an unusable manifest as drift.
function loadCommitted(manifestPath) {
  if (!existsSync(manifestPath)) return { manifest: null };
  let manifest;
  try {
    manifest = readJson(manifestPath);
  } catch (err) {
    return { error: err.message };
  }
  const v = validate(manifest, loadSchema('manifest'));
  return v.ok ? { manifest } : { error: `${MANIFEST_REL} is invalid: ${v.errors.join('; ')}` };
}

function setup(args, io, spec) {
  const flags = parseFlags(args, spec);
  const cwd = io.cwd ?? process.cwd();
  const repoRoot = findRepoRoot(cwd);
  if (!repoRoot) throw new UsageError(`not inside a git repository: ${cwd}`);
  const knownLibraries = flags['--libraries'] ? loadLibraries(flags['--libraries'], cwd) : [];
  return { flags, repoRoot, knownLibraries, manifestPath: join(repoRoot, MANIFEST_REL) };
}

async function guarded(io, fn) {
  try {
    return await fn();
  } catch (err) {
    io.stderr.write(`ontology: ${err.message}\n`);
    return 2;
  }
}

const SPEC = { booleans: ['--json'], values: ['--libraries'] };

function extractCommand(args, io) {
  return guarded(io, () => {
    const { flags, repoRoot, knownLibraries, manifestPath } = setup(args, io, { ...SPEC, booleans: ['--json', '--write'] });
    const committed = loadCommitted(manifestPath);
    if (committed.error) throw new Error(committed.error);
    const { manifest, warnings } = extractRepo(repoRoot, committed.manifest, { knownLibraries });
    if (flags['--write']) writeJsonStable(manifestPath, manifest);
    if (flags['--json']) io.stdout.write(stableJson({ manifest, warnings, written: Boolean(flags['--write']) }));
    else {
      io.stdout.write(stableJson(manifest));
      for (const w of warnings) io.stderr.write(`warning: ${w}\n`);
    }
    return 0;
  });
}

function checkCommand(args, io) {
  return guarded(io, () => {
    const { flags, repoRoot, knownLibraries, manifestPath } = setup(args, io, SPEC);
    const committed = loadCommitted(manifestPath);
    const { manifest: fresh, warnings, sourceErrors } = extractRepo(repoRoot, committed.manifest ?? null, { knownLibraries });
    let differences;
    if (committed.error) differences = [{ field: 'manifest', detail: committed.error }];
    else if (!committed.manifest) differences = [{ field: 'manifest', detail: `${MANIFEST_REL} is missing; run 'ontology extract --write'` }];
    else {
      differences = driftBetween(fresh, committed.manifest);
      for (const { id, detail } of sourceErrors) differences.push({ field: 'publishes', id, detail });
    }
    const ok = differences.length === 0;
    if (flags['--json']) io.stdout.write(stableJson({ ok, differences, warnings }));
    else {
      if (ok) io.stdout.write('manifest is up to date\n');
      else {
        io.stdout.write(`manifest drift (${differences.length}):\n`);
        for (const d of differences) io.stdout.write(`  ${d.field}${d.id ? ` ${d.id}` : ''}: ${d.detail}\n`);
      }
      for (const w of warnings) io.stderr.write(`warning: ${w}\n`);
    }
    return ok ? 0 : 1;
  });
}

function originOf(value, fallback, name) {
  try {
    return new URL(value || fallback).origin;
  } catch {
    throw new UsageError(`${name} is not a valid URL`);
  }
}

function hostOptions(env, fetchImpl) {
  const github = { token: env.GITHUB_TOKEN, tokenOrigin: originOf(env.GITHUB_API_URL, 'https://api.github.com', 'GITHUB_API_URL') };
  const gitlab = { token: env.GITLAB_TOKEN, tokenOrigin: originOf(env.CI_API_V4_URL, 'https://gitlab.com', 'CI_API_V4_URL') };
  return (entry) => ({ ...(entry.host === 'github' ? github : entry.host === 'gitlab' ? gitlab : {}), ...(fetchImpl && { fetchImpl }) });
}

function aggregateCommand(args, io) {
  return guarded(io, async () => {
    const flags = parseFlags(args, { booleans: ['--write', '--json'], values: ['--map'] });
    if (!flags['--map']) throw new UsageError('aggregate needs --map <dir>');
    const mapDir = resolve(io.cwd ?? process.cwd(), flags['--map']);
    if (!existsSync(mapDir) || !statSync(mapDir).isDirectory()) throw new UsageError(`--map: not a directory: ${mapDir}`);
    const optionsFor = hostOptions(io.env ?? process.env, io.fetchImpl);

    const { snapshot, errors, summary } = await aggregate({
      mapDir,
      fetchManifest: (entry) => hostFor(entry).fetchManifest(entry, optionsFor(entry)),
    });
    if (errors.length) {
      if (flags['--json']) io.stdout.write(stableJson({ ok: false, errors }));
      for (const e of errors) io.stderr.write(`ontology: ${e}
`);
      return 1;
    }
    const target = join(mapDir, 'snapshot.json');
    if (flags['--write']) writeJsonStable(target, snapshot);
    if (flags['--json']) io.stdout.write(stableJson({ ok: true, snapshot, summary, written: Boolean(flags['--write']) }));
    else if (!flags['--write']) io.stdout.write(stableJson(snapshot));

    io.stderr.write(`aggregate: ${summary.fetched.length} ok, ${summary.failed.length} failed
`);
    for (const { repo, error } of snapshot.fetchErrors) io.stderr.write(`  ${repo}: ${error}
`);
    if (flags['--write']) io.stderr.write(`wrote ${target}
`);
    return 0;
  });
}

const HOOK_SYNC_TIMEOUT_MS = 7000;

function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function syncNotices(sync, ctx) {
  const notices = [];
  if (!sync.ok) notices.push(`map ${sync.unreachable ? 'unreachable' : 'sync failed'} (${sync.warning}); ${ctx.snapshot ? 'using the cached snapshot' : 'no cached snapshot'}`);
  else if (!ctx.snapshot) notices.push(ctx.warnings[0] ?? 'map snapshot missing');
  if (ctx.snapshot && ctx.stale) {
    notices.push(ctx.ageDays === null ? 'map snapshot has no valid timestamp' : `map snapshot is ${plural(ctx.ageDays, 'day')} old (stale after ${ctx.config.staleDays})`);
  }
  const failed = ctx.snapshot?.fetchErrors?.length ?? 0;
  if (failed > 0) notices.push(`${plural(failed, 'repo')} failed to aggregate into the map`);
  return notices;
}

function readStdin(io) {
  return io.stdin ?? readFileSync(0, 'utf8');
}

// A hook must never break the session: every failure becomes a one-line message and exit 0.
function syncHook(io) {
  const say = (message) => io.stdout.write(`${JSON.stringify({ systemMessage: message })}
`);
  try {
    const input = JSON.parse(readStdin(io));
    const cwd = typeof input?.cwd === 'string' && input.cwd ? input.cwd : (io.cwd ?? process.cwd());
    const before = loadContext(cwd);
    if (!before) return 0;
    if (!before.config) {
      say(`system-ontology: ${before.warnings[0]}`);
      return 0;
    }
    const sync = syncMap(before.config.mapUrl, { timeoutMs: HOOK_SYNC_TIMEOUT_MS });
    const ctx = loadContext(cwd);
    const notices = syncNotices(sync, ctx);
    if (notices.length) say(`system-ontology: ${notices.join('; ')}`);
  } catch (err) {
    say(`system-ontology sync error: ${err.message}`);
  }
  return 0;
}

function syncCommand(args, io) {
  if (args.includes('--hook')) return syncHook(io);
  const flags = parseFlags(args, { booleans: ['--json'] });
  return guarded(io, () => {
    const cwd = io.cwd ?? process.cwd();
    const before = loadContext(cwd);
    if (!before) throw new UsageError(`no ${CONFIG_REL} found for ${cwd}`);
    if (!before.config) throw new Error(before.warnings[0]);
    const sync = syncMap(before.config.mapUrl);
    const ctx = loadContext(cwd);
    const unusable = !sync.ok && !ctx.snapshot;
    const warnings = [...(sync.ok ? [] : [sync.warning]), ...ctx.warnings];
    if (flags['--json']) {
      io.stdout.write(stableJson({
        ok: !unusable,
        synced: sync.ok && !sync.skipped,
        mapUrl: ctx.config.mapUrl,
        repoId: ctx.repoId,
        commit: ctx.mapCommit,
        generatedAt: ctx.snapshot?.generatedAt ?? null,
        ageDays: ctx.ageDays,
        stale: ctx.stale,
        staleDays: ctx.config.staleDays,
        fetchErrors: ctx.snapshot?.fetchErrors ?? [],
        warnings,
      }));
    } else {
      io.stdout.write(`map: ${ctx.config.mapUrl}
`);
      io.stdout.write(`commit: ${ctx.mapCommit ?? 'unknown'}
`);
      io.stdout.write(`age: ${ctx.ageDays === null ? 'unknown' : plural(ctx.ageDays, 'day')}
`);
      io.stdout.write(`stale: ${ctx.stale ? `yes (after ${ctx.config.staleDays} days)` : 'no'}
`);
      for (const w of warnings) io.stderr.write(`warning: ${w}
`);
    }
    return unusable ? 1 : 0;
  });
}

function queryContext(io) {
  const cwd = io.cwd ?? process.cwd();
  const ctx = loadContext(cwd);
  if (!ctx) throw new UsageError(`no ${CONFIG_REL} found for ${cwd}`);
  if (ctx.snapshot) return ctx;
  for (const w of ctx.warnings) io.stderr.write(`warning: ${w}\n`);
  return null;
}

function snapshotLine(ctx) {
  const age = ctx.ageDays === null ? 'age unknown' : `${ctx.ageDays}d old`;
  return `snapshot ${ctx.mapCommit ? ctx.mapCommit.slice(0, 7) : 'unknown'} (${age})${ctx.stale ? ' STALE' : ''}\n`;
}

function splitArgs(args, spec) {
  const flags = parseFlags(args.filter((a) => a.startsWith('--')), spec);
  return { flags, positional: args.filter((a) => !a.startsWith('--')) };
}

function recordAcks(io, repoRoot, files, kind) {
  for (const file of files) {
    try {
      recordAck(repoRoot, file, kind);
    } catch (err) {
      io.stderr.write(`warning: could not record ${kind} acknowledgement for ${file}: ${err.message}\n`);
    }
  }
}

const teamLabel = (c) => `${c.repo}${c.service ? ` (${c.service})` : ''}${c.team ? ` ${c.team}` : ''}`;

function formatReport(r) {
  const lines = [`${r.contractId} (${r.kind}) policy ${r.policy}`, `classification: ${r.classification}`];
  if (r.error) lines.push(`note: ${r.error}`);
  if (r.changes.length) {
    lines.push('changes:');
    for (const c of r.changes) lines.push(`  ${c.change} ${c.rule} ${c.element}: ${c.detail}`);
  }
  lines.push(r.consumers.length ? 'consumers:' : 'consumers: none listed');
  for (const c of r.consumers) lines.push(`  ${teamLabel(c)}`);
  return lines.join('\n');
}

function impactCommand(args, io) {
  return guarded(io, () => {
    const { flags, positional } = splitArgs(args, { booleans: ['--json'] });
    if (positional.length > 1) throw new UsageError('impact takes at most one path or contract id');
    const ctx = queryContext(io);
    if (!ctx) return 1;
    const cwd = io.cwd ?? process.cwd();
    const [target] = positional;

    let reports;
    let none = 'no contract changes in the working tree';
    if (target === undefined) reports = impactForWorkingTree(ctx);
    else {
      const isContract = ctx.index.contract(target) !== null;
      let report = isContract ? impactForContract(ctx, target) : null;
      if (isContract && !report) throw new UsageError(`${target} is published by another repo; run impact there`);
      if (!isContract) {
        const rel = toRepoRelative(ctx.repoRoot, resolve(cwd, target));
        if (rel === null) throw new UsageError(`${target} is outside the repository at ${ctx.repoRoot}`);
        report = impactForFile(ctx, rel);
      }
      reports = report ? [report] : [];
      none = `${target} is not a published contract source`;
    }

    recordAcks(io, ctx.repoRoot, reports.flatMap((r) => r.sources), 'impact');
    if (flags['--json']) io.stdout.write(stableJson(reports));
    else {
      io.stdout.write(reports.length ? `${reports.map(formatReport).join('\n\n')}\n` : `${none}\n`);
      io.stdout.write(snapshotLine(ctx));
    }
    return 0;
  });
}

function whereCommand(args, io) {
  return guarded(io, () => {
    const { flags, positional } = splitArgs(args, { booleans: ['--json'] });
    const query = positional.join(' ').trim();
    if (!query) throw new UsageError('where needs a path or description');
    const ctx = queryContext(io);
    if (!ctx) return 1;

    let normalized = query;
    const asPath = isPathQuery(query);
    if (asPath) {
      normalized = toRepoRelative(ctx.repoRoot, resolve(io.cwd ?? process.cwd(), query));
      if (normalized === null) throw new UsageError(`${query} is outside the repository at ${ctx.repoRoot}`);
    }
    const result = where(ctx, normalized);
    if (asPath) recordAcks(io, ctx.repoRoot, [normalized], 'where');

    if (flags['--json']) io.stdout.write(stableJson(result));
    else {
      io.stdout.write(result ? `home: ${result.repo}${result.path ? ` ${result.path}` : ''}\nreason: ${result.reason}\n` : `no canonical home found for ${query}\n`);
      io.stdout.write(snapshotLine(ctx));
    }
    return 0;
  });
}

function formatAnswer(a) {
  switch (a.type) {
    case 'consumers': {
      const rows = a.consumers.length ? a.consumers.map((c) => `  ${teamLabel(c)}`) : ['  none'];
      return [`consumers of ${a.element ? `${a.element} (${a.contract})` : a.contract}:`, ...rows].join('\n');
    }
    case 'depends-on': {
      const who = a.subject.service ? `${a.subject.service} (${a.subject.repo})` : a.subject.repo;
      const contracts = a.consumes.map((c) => `  contract ${c.contract}${c.uses ? ` [${c.uses.join(', ')}]` : ''}`);
      const libraries = a.libraries.map((l) => `  library ${l.library ?? `${l.ecosystem}:${l.package}`}`);
      const rows = [...contracts, ...libraries];
      return [`${who} depends on:`, ...(rows.length ? rows : ['  nothing'])].join('\n');
    }
    case 'owners': {
      const what = a.subject.path === undefined ? (a.subject.service ?? a.subject.repo) : `${a.subject.repo}:${a.subject.path}`;
      return `${what} is owned by ${a.owners.join(', ')}`;
    }
    default: {
      const { id, definition, aliases } = a.concept;
      return `${id}: ${definition ?? '(no definition)'}${aliases?.length ? `\naliases: ${aliases.join(', ')}` : ''}`;
    }
  }
}

function askCommand(args, io) {
  return guarded(io, () => {
    const { flags, positional } = splitArgs(args, { booleans: ['--json'] });
    const question = positional.join(' ').trim();
    if (!question) throw new UsageError('ask needs a question');
    const ctx = queryContext(io);
    if (!ctx) return 1;
    const result = ask(ctx, question);
    if (flags['--json']) io.stdout.write(stableJson(result));
    else {
      io.stdout.write(result.answer ? `${formatAnswer(result.answer)}\n` : `no answer: ${result.hint}\n`);
      io.stdout.write(snapshotLine(ctx));
    }
    return 0;
  });
}

const COMMANDS = { extract: extractCommand, check: checkCommand, aggregate: aggregateCommand, sync: syncCommand, impact: impactCommand, where: whereCommand, ask: askCommand };

export async function run(argv, io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const [cmd, ...rest] = argv;

  if (cmd === '--version' || cmd === '-v') {
    stdout.write(`${pluginVersion()}\n`);
    return 0;
  }
  if (cmd === undefined || cmd === '--help' || cmd === '-h') {
    stdout.write('usage: ontology <command> [options]\n');
    return cmd === undefined ? 2 : 0;
  }
  const handler = COMMANDS[cmd];
  if (!handler) {
    stderr.write(`ontology: unknown command '${cmd}'\n`);
    return 2;
  }
  return handler(rest, { ...io, stdout, stderr });
}
