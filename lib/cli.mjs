import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { recordAck } from './acks.mjs';
import { aggregate } from './aggregate.mjs';
import { ask } from './ask.mjs';
import { loadContext, snapshotSummary, syncMap } from './cache.mjs';
import { MANIFEST_REL, checkManifestDrift, loadCommitted } from './drift.mjs';
import { extractRepo } from './extract/index.mjs';
import { readJson, stableJson, writeJsonStable } from './json.mjs';
import { ciCheck } from './ci.mjs';
import { git } from './git.mjs';
import { hostFor } from './hosts/index.mjs';
import { parseRepoUrl } from './hosts/common.mjs';
import { CONFIG_REL } from './config.mjs';
import { formatAnswer, formatCiResults, formatPlan, formatReport, snapshotLine } from './format.mjs';
import { evaluateGuard } from './guard.mjs';
import { impactForContract, impactForFile, impactForWorkingTree } from './impact.mjs';
import { findRepoRoot, pluginVersion, toRepoRelative } from './paths.mjs';
import { InitRefusal, initRepo, scaffoldMap } from './init.mjs';
import { serveMcp } from './mcp.mjs';
import { executeStep, planForWorkingTree } from './plan.mjs';
import { locateQuery, where } from './where.mjs';

class UsageError extends Error {}

function parseFlags(args, { booleans, values = [], multi = [], positional = false }) {
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    if (positional && !args[i].startsWith('--')) {
      (flags._ ??= []).push(args[i]);
      continue;
    }
    const [name, inline] = args[i].split(/=(.*)/s);
    if (multi.includes(name)) {
      const value = inline ?? args[++i];
      if (value === undefined) throw new UsageError(`${name} needs a value`);
      (flags[name] ??= []).push(value);
    }
    else if (booleans.includes(name)) {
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
    return err instanceof InitRefusal ? 1 : 2;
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
    const { flags, repoRoot, knownLibraries } = setup(args, io, SPEC);
    const { ok, differences, warnings } = checkManifestDrift(repoRoot, { knownLibraries });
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

const HOSTS = ['github', 'gitlab', 'git'];

function inferHost(url, env) {
  const name = parseRepoUrl(url)?.host ?? '';
  if (name.includes('github')) return 'github';
  if (name.includes('gitlab')) return 'gitlab';
  if (env.GITHUB_ACTIONS === 'true') return 'github';
  if (env.GITLAB_CI === 'true') return 'gitlab';
  return null;
}

function repoEntryFor(ctx, flagHost, env) {
  const declared = ctx.snapshot?.repoHosts?.[ctx.repoId];
  if (declared) {
    if (flagHost !== undefined && flagHost !== declared.host) {
      throw new UsageError(`--host ${flagHost} conflicts with host '${declared.host}' declared for ${ctx.repoId} in the map`);
    }
    return { id: ctx.repoId, ...declared };
  }
  const remote = git(['remote', 'get-url', 'origin'], { cwd: ctx.repoRoot });
  const url = ctx.snapshot?.repos?.[ctx.repoId]?.repo?.url ?? (remote.ok ? remote.stdout.trim() : '');
  const host = flagHost ?? inferHost(url, env);
  return host ? { id: ctx.repoId, host, url } : null;
}

function pullRequestNumber(flagPr, env) {
  if (flagPr !== undefined) {
    if (!/^\d+$/.test(flagPr) || Number(flagPr) < 1) throw new UsageError('--pr must be a positive integer');
    return Number(flagPr);
  }
  if (env.GITHUB_EVENT_PATH) {
    try {
      const n = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')).pull_request?.number;
      if (Number.isSafeInteger(n) && n > 0) return n;
    } catch {}
  }
  return /^\d+$/.test(env.CI_MERGE_REQUEST_IID ?? '') && Number(env.CI_MERGE_REQUEST_IID) > 0 ? Number(env.CI_MERGE_REQUEST_IID) : null;
}

function ciCommand(args, io) {
  return guarded(io, async () => {
    const flags = parseFlags(args, { booleans: ['--json'], values: ['--base', '--head', '--host', '--pr', '--libraries'] });
    if (!flags['--base'] || !flags['--head']) throw new UsageError('ci needs --base <ref> and --head <ref>');
    if (flags['--host'] !== undefined && !HOSTS.includes(flags['--host'])) throw new UsageError(`--host must be one of ${HOSTS.join(', ')}`);
    const env = io.env ?? process.env;
    const cwd = io.cwd ?? process.cwd();
    const number = pullRequestNumber(flags['--pr'], env);
    const knownLibraries = flags['--libraries'] ? loadLibraries(flags['--libraries'], cwd) : [];

    const ctx = loadContext(cwd);
    if (!ctx) throw new UsageError(`no ${CONFIG_REL} found for ${cwd}`);
    if (!ctx.config) throw new Error(ctx.warnings[0]);

    const entry = ctx.snapshot ? repoEntryFor(ctx, flags['--host'], env) : null;
    const result = await ciCheck(ctx, {
      base: flags['--base'],
      head: flags['--head'],
      host: entry ? hostFor(entry) : null,
      pr: number === null ? null : { repo: entry, number },
      hostOpts: hostOptions(env, io.fetchImpl)(entry ?? {}),
      knownLibraries,
    });
    io.stdout.write(flags['--json'] ? stableJson(result) : `${formatCiResults(result)}\n`);
    return result.ok ? 0 : 1;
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

// impact (an array) and where (an object or null) keep the stdout shape skills and scripts parse,
// so their snapshot facts go to stderr as one JSON line; object payloads carry a `snapshot` field instead.
function snapshotToStderr(io, ctx) {
  io.stderr.write(`${JSON.stringify({ snapshot: snapshotSummary(ctx) })}\n`);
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
    const warnings = [];
    if (target === undefined) {
      reports = impactForWorkingTree(ctx, { warnings });
      if (warnings.length) none = 'could not determine the working tree changes';
    } else {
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

    for (const w of warnings) io.stderr.write(`warning: ${w}\n`);
    recordAcks(io, ctx.repoRoot, reports.flatMap((r) => r.sources), 'impact');
    if (flags['--json']) {
      io.stdout.write(stableJson(reports));
      snapshotToStderr(io, ctx);
    } else {
      io.stdout.write(reports.length ? `${reports.map(formatReport).join('\n\n')}\n` : `${none}\n`);
      io.stdout.write(snapshotLine(ctx));
    }
    return warnings.length && !reports.length ? 1 : 0;
  });
}

function whereCommand(args, io) {
  return guarded(io, () => {
    const { flags, positional } = splitArgs(args, { booleans: ['--json'] });
    const query = positional.join(' ').trim();
    if (!query) throw new UsageError('where needs a path or description');
    const ctx = queryContext(io);
    if (!ctx) return 1;

    const { asPath, normalized } = locateQuery(ctx.repoRoot, query, io.cwd ?? process.cwd());
    if (normalized === null) throw new UsageError(`${query} is outside the repository at ${ctx.repoRoot}`);
    const result = where(ctx, normalized, { asPath });
    if (asPath) recordAcks(io, ctx.repoRoot, [normalized], 'where');

    if (flags['--json']) {
      io.stdout.write(stableJson(result));
      snapshotToStderr(io, ctx);
    } else {
      io.stdout.write(result ? `home: ${result.repo}${result.path ? ` ${result.path}` : ''}\nreason: ${result.reason}\n` : `no canonical home found for ${query}\n`);
      io.stdout.write(snapshotLine(ctx));
    }
    return 0;
  });
}

function askCommand(args, io) {
  return guarded(io, () => {
    const { flags, positional } = splitArgs(args, { booleans: ['--json'] });
    const question = positional.join(' ').trim();
    if (!question) throw new UsageError('ask needs a question');
    const ctx = queryContext(io);
    if (!ctx) return 1;
    const result = ask(ctx, question);
    if (flags['--json']) io.stdout.write(stableJson({ ...result, snapshot: snapshotSummary(ctx) }));
    else {
      io.stdout.write(result.answer ? `${formatAnswer(result.answer)}\n` : `no answer: ${result.hint}\n`);
      io.stdout.write(snapshotLine(ctx));
    }
    return 0;
  });
}

function searchRootsOf(flags, cwd) {
  return flags['--search']?.map((dir) => resolve(cwd, dir));
}

function planCommand(args, io) {
  return guarded(io, () => {
    const flags = parseFlags(args, { booleans: ['--json'], multi: ['--search'] });
    const ctx = queryContext(io);
    if (!ctx) return 1;
    const warnings = [];
    const plan = planForWorkingTree(ctx, { warnings, searchRoots: searchRootsOf(flags, io.cwd ?? process.cwd()) });
    for (const w of warnings) io.stderr.write(`warning: ${w}\n`);
    if (flags['--json']) io.stdout.write(stableJson({ ...plan, snapshot: snapshotSummary(ctx) }));
    else {
      io.stdout.write(`${formatPlan(plan)}\n`);
      io.stdout.write(snapshotLine(ctx));
    }
    return warnings.length && !plan.steps.length ? 1 : 0;
  });
}

function planExecCommand(args, io) {
  return guarded(io, async () => {
    const flags = parseFlags(args, { booleans: ['--json'], values: ['--mode'], multi: ['--search'], positional: true });
    const given = flags._ ?? [];
    if (given.length !== 1 || !/^\d+$/.test(given[0]) || Number(given[0]) < 1) throw new UsageError('plan-exec needs a step number (1 or more)');
    if (flags['--mode'] !== 'branch' && flags['--mode'] !== 'issue') throw new UsageError('plan-exec needs --mode branch|issue');
    const n = Number(given[0]);
    const ctx = queryContext(io);
    if (!ctx) return 1;
    const searchRoots = searchRootsOf(flags, io.cwd ?? process.cwd());
    const warnings = [];
    const plan = planForWorkingTree(ctx, { warnings, searchRoots });
    for (const w of warnings) io.stderr.write(`warning: ${w}\n`);
    if (!plan.steps.some((s) => s.n === n)) {
      io.stderr.write(`ontology: plan has no step ${n} (${plan.steps.length} steps)\n`);
      return 1;
    }
    const result = await executeStep(ctx, plan, n, { mode: flags['--mode'], searchRoots });
    if (flags['--json']) io.stdout.write(stableJson({ n, mode: flags['--mode'], ...result }));
    else {
      io.stdout.write(`${result.detail}\n`);
      if (flags['--mode'] === 'branch') io.stdout.write("note: branches start from the clone's current HEAD; steps in the current repository need a clean tree (commit or stash first)\n");
    }
    return result.ok ? 0 : 1;
  });
}

function initCommand(args, io) {
  return guarded(io, () => {
    const flags = parseFlags(args, { booleans: ['--write', '--force', '--json'], values: ['--map', '--repo-id', '--kind', '--stale-days'] });
    const cwd = io.cwd ?? process.cwd();
    const repoRoot = findRepoRoot(cwd);
    if (!repoRoot) throw new UsageError(`not inside a git repository: ${cwd}`);
    if (flags['--stale-days'] !== undefined && !/^\d+$/.test(flags['--stale-days'])) throw new UsageError('--stale-days must be a non-negative integer');
    const result = initRepo(repoRoot, {
      mapUrl: flags['--map'],
      repoId: flags['--repo-id'],
      kind: flags['--kind'],
      staleDays: flags['--stale-days'] === undefined ? undefined : Number(flags['--stale-days']),
      write: Boolean(flags['--write']),
      force: Boolean(flags['--force']),
    });
    if (flags['--json']) {
      io.stdout.write(stableJson({ manifest: result.manifest, config: result.config, prompts: result.prompts, warnings: result.warnings, written: result.written }));
      return 0;
    }
    for (const w of result.warnings) io.stderr.write(`warning: ${w}\n`);
    io.stdout.write(`draft ${MANIFEST_REL}:\n${stableJson(result.manifest)}`);
    io.stdout.write(`draft ${CONFIG_REL}:\n${stableJson(result.config)}`);
    io.stdout.write(`confirm before relying on this draft:\n${result.prompts.map((p) => `  - ${p}\n`).join('')}`);
    if (flags['--write']) io.stdout.write(`wrote ${result.written.join(', ')} (not committed)\n`);
    else if (result.existingManifest) io.stdout.write(`${MANIFEST_REL} already exists; --write needs --force to overwrite it\n`);
    else io.stdout.write('nothing written; add --write to create both files\n');
    return 0;
  });
}

function initMapCommand(args, io) {
  return guarded(io, () => {
    const { positional } = splitArgs(args, { booleans: [] });
    if (positional.length !== 1) throw new UsageError('init-map needs exactly one directory');
    const written = scaffoldMap(resolve(io.cwd ?? process.cwd(), positional[0]));
    io.stdout.write(written.map((p) => `${p}\n`).join(''));
    io.stdout.write('next: push this directory as your map repo and add the ONTOLOGY_READ_TOKEN secret (GitLab: the GITLAB_TOKEN variable); see README.md\n');
    return 0;
  });
}

// A guard must never break the session: any failure allows the edit and says so in one line.
function guardCommand(io) {
  const emit = (payload) => io.stdout.write(`${JSON.stringify(payload)}\n`);
  try {
    const result = evaluateGuard(JSON.parse(readStdin(io)));
    if (result.decision === 'deny') {
      emit({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: result.reason } });
    } else if (result.message) emit({ systemMessage: result.message });
  } catch (err) {
    emit({ systemMessage: `system-ontology guard error: ${err.message} (edit allowed)` });
  }
  return 0;
}

function mcpCommand(args, io) {
  if (args.length) {
    io.stderr.write('ontology: mcp takes no arguments\n');
    return 2;
  }
  return serveMcp({ output: io.stdout, stderr: io.stderr, cwd: io.cwd });
}

const COMMANDS = { extract: extractCommand, check: checkCommand, aggregate: aggregateCommand, sync: syncCommand, impact: impactCommand, where: whereCommand, ask: askCommand, plan: planCommand, 'plan-exec': planExecCommand, guard: (args, io) => guardCommand(io), ci: ciCommand, init: initCommand, 'init-map': initMapCommand, mcp: mcpCommand };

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
