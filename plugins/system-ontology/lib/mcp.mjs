import { resolve } from 'node:path';
import { loadContext, snapshotSummary } from './cache.mjs';
import { CONFIG_REL } from './config.mjs';
import { consumerRow } from './graph.mjs';
import { impactForFile, impactForWorkingTree } from './impact.mjs';
import { terms } from './meaning.mjs';
import { pluginVersion, toRepoRelative } from './paths.mjs';
import { validate } from './schema.mjs';
import { locateQuery, where } from './where.mjs';

const SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_LINE = 1024 * 1024;

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

const asArray = (v) => (Array.isArray(v) ? v : []);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

class ToolError extends Error {}

class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const text = (body, isError = false) => ({ content: [{ type: 'text', text: body }], ...(isError && { isError: true }) });
const json = (value) => text(JSON.stringify(value, null, 2));

const stringArg = { type: 'string', minLength: 1 };
const schemaOf = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

const TOOLS = [
  {
    name: 'consumers_of',
    description: 'Lists the repos and teams that consume a published contract, optionally only those using the given elements.',
    inputSchema: schemaOf({ contract: stringArg, elements: { type: 'array', items: stringArg } }, ['contract']),
    run: (ctx, { contract, elements }) => {
      const entry = ctx.index.contract(contract);
      if (!entry) throw new ToolError(`no contract '${contract}' in the map snapshot`);
      const affected = elements?.length ? elements : undefined;
      const consumers = ctx.index.consumersOf(entry.contract.id, affected).map(consumerRow);
      return { contract: entry.contract.id, ...(affected && { elements: affected }), consumers };
    },
  },
  {
    name: 'impact_of',
    description: 'Reports the contract change, its classification and the affected consumers for one file, or for every changed file in the working tree when no path is given.',
    inputSchema: schemaOf({ path: stringArg }),
    run: (ctx, { path }) => {
      const warnings = [];
      if (path === undefined) return { reports: impactForWorkingTree(ctx, { warnings }), warnings };
      const rel = toRepoRelative(ctx.repoRoot, resolve(ctx.repoRoot, path));
      if (rel === null) throw new ToolError(`${path} is outside the repository at ${ctx.repoRoot}`);
      const report = impactForFile(ctx, rel);
      return { reports: report ? [report] : [], warnings, ...(!report && { note: `${path} is not a published contract source` }) };
    },
  },
  {
    name: 'canonical_home',
    description: 'Answers which repo and path should own a file or concept, from the canonical-home and duplication rules and the glossary.',
    inputSchema: schemaOf({ query: stringArg }, ['query']),
    run: (ctx, { query }, cwd) => {
      const { asPath, normalized } = locateQuery(ctx.repoRoot, query, cwd);
      if (normalized === null) throw new ToolError(`${query} is outside the repository at ${ctx.repoRoot}`);
      const home = where(ctx, normalized, { asPath });
      return home ? { home } : { home: null, hint: `no canonical home found for ${query}` };
    },
  },
  {
    name: 'resolve_concept',
    description: 'Returns the glossary concept (definition, aliases, home) that a term names, matching concept ids and aliases case-insensitively.',
    inputSchema: schemaOf({ term: stringArg }, ['term']),
    run: (ctx, { term }) => {
      const wanted = terms(term).join(' ');
      const concept = asArray(ctx.snapshot.glossary?.concepts).find(
        (c) => terms(c.id).join(' ') === wanted || asArray(c.aliases).some((a) => terms(a).join(' ') === wanted),
      );
      return concept ? { concept } : { concept: null, hint: `no glossary concept or alias '${term}'` };
    },
  },
  {
    name: 'snapshot_info',
    description: 'Describes the cached map snapshot: commit, age, staleness, repo count and aggregation errors.',
    inputSchema: schemaOf({}),
    needsSnapshot: false,
    run: (ctx) => ({
      mapCommit: ctx.mapCommit,
      ageDays: ctx.ageDays,
      stale: ctx.stale,
      generatedAt: ctx.snapshot?.generatedAt ?? null,
      repos: Object.keys(ctx.snapshot?.repos ?? {}).length,
      fetchErrors: ctx.snapshot?.fetchErrors ?? [],
      warnings: ctx.warnings,
    }),
  },
];

const TOOLS_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

function callTool(params, cwd) {
  if (!isObject(params) || typeof params.name !== 'string') throw new RpcError(INVALID_PARAMS, 'tools/call needs a tool name');
  const tool = TOOLS_BY_NAME.get(params.name);
  if (!tool) throw new RpcError(INVALID_PARAMS, `unknown tool '${params.name}'`);

  const args = params.arguments ?? {};
  const { ok, errors } = validate(args, tool.inputSchema);
  if (!ok) return text(`invalid arguments for ${tool.name}: ${errors.join('; ')}`, true);

  const ctx = loadContext(cwd);
  if (!ctx) return text(`system-ontology is not configured here: no ${CONFIG_REL} found for ${cwd}. Run \`ontology init\` to create one.`);
  if (!ctx.snapshot && tool.needsSnapshot !== false) {
    return text(`no map snapshot available: ${ctx.warnings.join('; ') || 'run `ontology sync`'}`, true);
  }
  try {
    return json({ ...tool.run(ctx, args, cwd), snapshot: snapshotSummary(ctx) });
  } catch (err) {
    if (err instanceof ToolError) return text(err.message, true);
    throw err;
  }
}

function initialize(params) {
  const asked = isObject(params) ? params.protocolVersion : undefined;
  return {
    protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0],
    capabilities: { tools: {} },
    serverInfo: { name: 'system-ontology', version: pluginVersion() },
  };
}

function methods(cwd) {
  return {
    initialize,
    ping: () => ({}),
    'tools/list': () => ({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema, annotations: { readOnlyHint: true } })) }),
    'tools/call': (params) => callTool(params, cwd),
  };
}

function reply(id, payload) {
  return { jsonrpc: '2.0', id, ...payload };
}

const failure = (id, code, message) => reply(id, { error: { code, message } });

/** Returns the response for one parsed message, or null when none is owed. */
function handleMessage(msg, table, stderr) {
  if (Array.isArray(msg)) return failure(null, INVALID_REQUEST, 'batch not supported');
  if (!isObject(msg)) return failure(null, INVALID_REQUEST, 'request must be a JSON object');

  const isRequest = Object.hasOwn(msg, 'id');
  if (typeof msg.method !== 'string') {
    // A response to a request this server never sent.
    if (isRequest && ('result' in msg || 'error' in msg)) return null;
    return isRequest ? failure(typeof msg.id === 'string' || typeof msg.id === 'number' ? msg.id : null, INVALID_REQUEST, 'missing method') : null;
  }
  if (!isRequest) return null;
  if (typeof msg.id !== 'string' && typeof msg.id !== 'number') return failure(null, INVALID_REQUEST, 'id must be a string or number');
  if (msg.jsonrpc !== '2.0') return failure(msg.id, INVALID_REQUEST, 'jsonrpc must be "2.0"');

  const handler = Object.hasOwn(table, msg.method) ? table[msg.method] : null;
  if (!handler) return failure(msg.id, METHOD_NOT_FOUND, `method not found: ${msg.method}`);
  try {
    return reply(msg.id, { result: handler(msg.params) });
  } catch (err) {
    if (err instanceof RpcError) return failure(msg.id, err.code, err.message);
    stderr.write(`system-ontology mcp: ${msg.method} failed: ${err.stack ?? err.message}\n`);
    return failure(msg.id, INTERNAL_ERROR, `internal error: ${err.message}`);
  }
}

/**
 * Serves newline-delimited JSON-RPC 2.0 until `input` ends. Only protocol messages go to `output`;
 * diagnostics go to `stderr`. Resolves to the exit code (0).
 */
export function serveMcp({ input = process.stdin, output = process.stdout, stderr = process.stderr, cwd = process.cwd() } = {}) {
  const table = methods(cwd);
  const send = (message) => output.write(`${JSON.stringify(message)}\n`);
  output.on?.('error', () => {});

  const handleLine = (line) => {
    const raw = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (!raw.trim()) return;
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch (err) {
      send(failure(null, PARSE_ERROR, `parse error: ${err.message}`));
      return;
    }
    const response = handleMessage(msg, table, stderr);
    if (response) send(response);
  };

  return new Promise((done) => {
    let pending = '';
    let discarding = false;

    const tooLong = () => send(failure(null, PARSE_ERROR, `parse error: line exceeds ${MAX_LINE} characters`));

    const consume = (chunk) => {
      let rest = chunk;
      for (;;) {
        const nl = rest.indexOf('\n');
        if (nl === -1) break;
        const piece = rest.slice(0, nl);
        rest = rest.slice(nl + 1);
        if (discarding) discarding = false;
        else if (pending.length + piece.length > MAX_LINE) tooLong();
        else handleLine(pending + piece);
        pending = '';
      }
      if (discarding) return;
      pending += rest;
      if (pending.length > MAX_LINE) {
        tooLong();
        pending = '';
        discarding = true;
      }
    };

    input.setEncoding?.('utf8');
    input.on('data', consume);
    input.on('error', (err) => {
      stderr.write(`system-ontology mcp: input error: ${err.message}\n`);
      done(0);
    });
    input.on('end', () => {
      if (pending && !discarding) handleLine(pending);
      done(0);
    });
  });
}
