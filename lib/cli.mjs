import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { aggregate } from './aggregate.mjs';
import { driftBetween, extractRepo } from './extract/index.mjs';
import { readJson, stableJson, writeJsonStable } from './json.mjs';
import { hostFor } from './hosts/index.mjs';
import { findRepoRoot } from './paths.mjs';
import { loadSchema, validate } from './schema.mjs';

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

const COMMANDS = { extract: extractCommand, check: checkCommand, aggregate: aggregateCommand };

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
