import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { git } from './git.mjs';
import { buildConsumerIndex, manifestIdentityProblem } from './graph.mjs';
import { stableJson } from './json.mjs';
import { loadSchema, validate } from './schema.mjs';

const CONCURRENCY = 8;

function readMapFile(mapDir, name, schemaName) {
  let doc;
  try {
    doc = JSON.parse(readFileSync(join(mapDir, name), 'utf8').replace(/^﻿/, ''));
  } catch (err) {
    return { errors: [`${name}: ${err.code === 'ENOENT' ? 'file not found' : `invalid JSON (${err.message})`}`] };
  }
  const v = validate(doc, loadSchema(schemaName));
  return v.ok ? { doc, errors: [] } : { errors: v.errors.map((e) => `${name}: ${e}`) };
}

function readRules(mapDir) {
  const dir = join(mapDir, 'rules');
  if (!existsSync(dir)) return { doc: {}, errors: [] };
  const merged = {};
  const errors = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
    const r = readMapFile(mapDir, `rules/${file}`, 'rules');
    errors.push(...r.errors);
    for (const [key, list] of Object.entries(r.doc ?? {})) merged[key] = [...(merged[key] ?? []), ...list];
  }
  return { doc: merged, errors };
}

function readPreviousSnapshot(mapDir) {
  const path = join(mapDir, 'snapshot.json');
  try {
    const doc = JSON.parse(readFileSync(path, 'utf8').replace(/^﻿/, ''));
    return validate(doc, loadSchema('snapshot')).ok ? doc : null;
  } catch {
    return null;
  }
}

function mapCommit(mapDir) {
  if (!existsSync(join(mapDir, '.git'))) return undefined;
  const r = git(['rev-parse', 'HEAD'], { cwd: mapDir });
  return r.ok ? r.stdout.trim() : undefined;
}

async function mapPool(items, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
  return results;
}

async function safeFetch(fetchManifest, entry) {
  try {
    const r = await fetchManifest(entry);
    return r?.ok ? r : { ok: false, error: r?.error ?? 'fetch failed' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;
const withoutStamp = ({ generatedAt, mapCommit, ...rest }) => stableJson(rest);

// The hourly job would otherwise commit a new snapshot every run just for the timestamp. mapCommit is
// excluded too: committing the snapshot moves the map HEAD, so it differs on every run. Refreshed daily.
function keepUnchangedTimestamp(snapshot, previous, at) {
  if (!previous) return;
  const age = at.getTime() - Date.parse(previous.generatedAt);
  if (!(age >= 0 && age < DAY_MS) || withoutStamp(snapshot) !== withoutStamp(previous)) return;
  snapshot.generatedAt = previous.generatedAt;
  if (previous.mapCommit === undefined) delete snapshot.mapCommit;
  else snapshot.mapCommit = previous.mapCommit;
}

export async function aggregate({ mapDir, fetchManifest, now = () => new Date() }) {
  const repos = readMapFile(mapDir, 'repos.json', 'repos');
  const teams = readMapFile(mapDir, 'teams.json', 'teams');
  const glossary = readMapFile(mapDir, 'glossary.json', 'glossary');
  const rules = readRules(mapDir);
  const errors = [...repos.errors, ...teams.errors, ...glossary.errors, ...rules.errors];

  if (repos.doc) {
    const seen = new Set();
    for (const { id } of repos.doc) {
      if (seen.has(id)) errors.push(`repos.json: duplicate repo id '${id}'`);
      seen.add(id);
    }
  }
  if (errors.length) return { snapshot: null, errors };

  const at = now().toISOString();
  const previous = readPreviousSnapshot(mapDir);
  const priorFailure = new Map((previous?.fetchErrors ?? []).map((e) => [e.repo, e]));
  const results = await mapPool(repos.doc, (entry) => safeFetch(fetchManifest, entry));

  const manifests = {};
  const fetchErrors = [];
  const summary = { fetched: [], failed: [] };
  repos.doc.forEach((entry, i) => {
    const fetched = results[i];
    const problem = fetched.ok ? manifestIdentityProblem(fetched.manifest, entry.id) : null;
    const r = problem ? { ok: false, error: problem } : fetched;
    if (r.ok) {
      manifests[entry.id] = r.manifest;
      summary.fetched.push(entry.id);
      return;
    }
    if (previous?.repos?.[entry.id]) manifests[entry.id] = previous.repos[entry.id];
    fetchErrors.push({ repo: entry.id, error: r.error, at: priorFailure.get(entry.id)?.at ?? at });
    summary.failed.push(entry.id);
  });

  const repoHosts = Object.fromEntries(
    [...repos.doc].sort((a, b) => (a.id < b.id ? -1 : 1)).map(({ id, host, url, project }) => [id, { host, url, ...(project !== undefined && { project }) }]),
  );
  const sorted = Object.fromEntries(Object.entries(manifests).sort(([a], [b]) => (a < b ? -1 : 1)));
  const snapshot = {
    schemaVersion: 1,
    generatedAt: at,
    repos: sorted,
    consumerIndex: buildConsumerIndex(sorted),
    teams: teams.doc,
    glossary: glossary.doc,
    rules: rules.doc,
    fetchErrors,
    repoHosts,
  };
  const commit = mapCommit(mapDir);
  if (commit) snapshot.mapCommit = commit;
  keepUnchangedTimestamp(snapshot, previous, now());

  const v = validate(snapshot, loadSchema('snapshot'));
  if (!v.ok) return { snapshot: null, errors: v.errors.map((e) => `snapshot: ${e}`) };
  return { snapshot, errors: [], summary };
}
