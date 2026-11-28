# system-ontology Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship `plugins/system-ontology`, a Claude Code plugin that gives agents a cross-repo model of a microservice system (contracts, consumers, shared libraries, canonical homes, owners) and uses it to block breaking or misplaced edits, plan cross-repo changes, and gate PRs in CI.

**Architecture:** One zero-dependency Node CLI (`bin/ontology.mjs` → `lib/*`) is the only implementation. Per-repo `.ontology/manifest.json` files are extracted from contract artifacts, aggregated by CI into a central map repo's `snapshot.json`, and cached locally. Hooks, skills, the MCP server, and CI templates all call the CLI.

**Tech Stack:** Node ≥ 20, ES modules (`.mjs`), `node:test`, git CLI; optional `gh` / `glab`; GitHub and GitLab REST APIs via global `fetch`.

**Spec:** `docs/superpowers/specs/2026-11-27-system-ontology-design.md`

## Global Constraints

- Plugin lives at `plugins/system-ontology/`; directory name, `plugin.json` `name`, and `marketplace.json` entry `name` are all `system-ontology`; `source` is exactly `./plugins/system-ontology`.
- Versions in `plugin.json` and `marketplace.json` identical; start at `0.1.0`.
- Zero runtime dependencies. No `package.json` dependencies; tests via `tests/run.mjs` (plain Node).
- Hooks and the MCP server never break the session: on any internal error, allow and emit a one-line warning; exit 0.
- Hooks read only the local cache, never the network. Network use: `git fetch`/`git clone` of the map repo, host APIs in `aggregate`/`ci`, and `gh`/`glab` only after per-repo user approval. All disclosed in README.
- Paths inside the plugin use `${CLAUDE_PLUGIN_ROOT}`; never hardcoded absolute paths.
- Stale threshold default: 7 days. Default contract policy: `breaking-needs-consumer-ack`. Policies: `breaking-needs-consumer-ack`, `ack-by-anyone`, `breaking-forbidden`, `free`.
- Contract kinds: `http`, `grpc`, `event`, `lib-api`. Contract id format: `<repo-id>/<contract-name>`.
- Hosts: `github`, `gitlab` first-class; `git` (plain) supports map, guard, impact, plan; PR/issue drafting and approval acks report "unavailable on plain git".
- Write JSON with 2-space indent, sorted object keys, trailing newline (stable diffs).
- Code comments: only non-obvious why (user's global rule).

## Review Focus

- **Windows paths in hook input** (`C:\repo\api\openapi.yaml`, mixed case drive letters) must resolve to the same repo-relative POSIX path the manifest stores. Test in Task 2 (`toRepoRelative`) and Task 17 (guard on a backslash path).
- **CRLF line endings** in OpenAPI YAML, `.proto`, and `CODEOWNERS` must parse identically to LF. Tests in Tasks 4, 6, 9.
- **Offline or slow map remote** at session start must not delay the session beyond the timeout or fail it; cached snapshot stays usable and is flagged. Test in Task 14 (`syncMap` with an unreachable URL returns `ok:false` within timeout and leaves the previous cache intact).
- **Editing in a repo with no `.ontology/`, or outside any git repo** (scratch files, `/tmp`) must be a silent, fast allow. Test in Task 17.
- **Consumer still references a contract's old id after a rename** must still be found as a consumer via `formerly`. Test in Task 11.

---

## File Structure

```
plugins/system-ontology/
  .claude-plugin/plugin.json
  README.md  CHANGELOG.md
  .mcp.json
  hooks/hooks.json
  bin/ontology.mjs                 entry: imports lib/cli.mjs, run(process.argv.slice(2))
  lib/
    cli.mjs                        command dispatch, --json flag, exit codes
    json.mjs                       readJson, writeJsonStable, sha256
    paths.mjs                      toPosix, toRepoRelative, findRepoRoot, gitDir, dataDir, matchGlob
    git.mjs                        git(args, {cwd, timeoutMs}), showFile(cwd, ref, path)
    schema.mjs                     validate(doc, schema)
    yaml.mjs                       parseYaml(text)
    extract/openapi.mjs  extract/proto.mjs  extract/jsonschema.mjs
    extract/deps.mjs  extract/codeowners.mjs  extract/index.mjs
    diff/openapi.mjs  diff/proto.mjs  diff/jsonschema.mjs  diff/libapi.mjs  diff/index.mjs
    graph.mjs                      buildIndex(snapshot)
    hosts/github.mjs  hosts/gitlab.mjs  hosts/git.mjs  hosts/index.mjs
    aggregate.mjs
    config.mjs  cache.mjs
    rules.mjs  meaning.mjs
    acks.mjs
    impact.mjs  where.mjs  ask.mjs
    guard.mjs
    plan.mjs
    ci.mjs
    init.mjs
    mcp.mjs
  schema/  manifest.schema.json snapshot.schema.json rules.schema.json glossary.schema.json
           teams.schema.json repos.schema.json config.schema.json api.schema.json
  skills/  impact/SKILL.md where/SKILL.md plan/SKILL.md ask/SKILL.md init/SKILL.md
  templates/
    map-repo/  repos.json teams.json glossary.json rules/default.json README.md
               .github/workflows/aggregate.yml .gitlab-ci.yml
    ci/        github-ontology.yml gitlab-ontology.yml
  tests/
    run.mjs                        spawns node --test on tests/*.test.mjs with a temp CLAUDE_PLUGIN_DATA
    helpers.mjs                    makeRepo(fixture), tmpDir(), runCli(args, {cwd, env})
    fixtures/org/{orders-svc,billing-svc,notify-svc,shared-money,system-map}/
    *.test.mjs
```

Fixture org (built up across tasks, final shape):
- `orders-svc` (service, team `@acme/orders`): publishes `orders-svc/orders-api` (http, `api/openapi.yaml`: `GET /orders/{id}` → `Order{id:string, total:number, currency:string, status: enum[pending,paid,shipped]}`, `POST /orders` with request `NewOrder{items:array}`), publishes `orders-svc/order-events` (event, `events/order-placed.schema.json`, title `OrderPlaced`); `package.json` depends on `@acme/money`.
- `billing-svc` (team `@acme/billing`): consumes `orders-svc/orders-api` uses `["GET /orders/{id}"]`, consumes `orders-svc/order-events` uses `["event:OrderPlaced"]`; publishes `billing-svc/invoice-rpc` (grpc, `proto/invoice.proto`: `service InvoiceService { rpc GetInvoice(GetInvoiceRequest) returns (Invoice); }`); `pom.xml` depends on `com.acme:money`.
- `notify-svc` (team `@acme/notify`): consumes `orders-svc/order-events` (no `uses` → whole contract), consumes `billing-svc/invoice-rpc` uses `["rpc:InvoiceService.GetInvoice"]`; `pyproject.toml`.
- `shared-money` (shared-lib, team `@acme/platform`): library `shared-money` packages npm `@acme/money`, maven `com.acme:money`; `publicPaths: ["src/**"]`; `api.json` with `formatMoney(amount: number, currency: string): string`, `parseMoney(text: string): Money`.
- `system-map`: `repos.json` (the four repos, host `github`), `teams.json` (four teams with `members`), `glossary.json` (concept `money`, aliases `["currency","amount","price"]`, home `{repo:"shared-money", path:"src/"}`), `rules/default.json` (canonical home `paths:["**/money/**"]` → `shared-money`; duplication for `shared-money` with `symbols:["formatMoney","parseMoney"]`).

Fixtures are plain directories; `makeRepo(name)` copies one into a temp dir, runs `git init`, commits, and returns the path.

Element naming (used by extractors, diffs, consumers' `uses`): http `"<METHOD> <path>"`, grpc `"rpc:<Service>.<Rpc>"` and `"message:<Name>"`, event `"event:<Name>"`, lib-api `"symbol:<name>"`.

Shared types (JSDoc typedefs in `lib/diff/index.mjs`):
- `Change = { element: string, change: 'breaking'|'additive'|'neutral', rule: string, detail: string, affects: string[] }` — `affects` lists consumer-facing elements (operations / rpcs / events / symbols) impacted.
- `DiffResult = { classification: 'breaking'|'additive'|'neutral'|'unknown', changes: Change[], error?: string }`.

---

### Task 1: Scaffold the plugin

**Files:**
- Create: `plugins/system-ontology/.claude-plugin/plugin.json`, `README.md`, `CHANGELOG.md`, `bin/ontology.mjs`, `lib/cli.mjs`, `tests/run.mjs`, `tests/helpers.mjs`, `tests/cli.test.mjs`
- Modify: `.claude-plugin/marketplace.json` (add entry), `README.md` (Available plugins list)

**Interfaces:**
- Produces: `run(argv: string[], io?: {stdout, stderr, cwd, env}) => Promise<number>` in `lib/cli.mjs` (returns exit code: 0 ok, 1 check failed, 2 usage). `bin/ontology.mjs` sets `process.exitCode = await run(process.argv.slice(2))`.
- Produces: `tests/helpers.mjs` exports `tmpDir(prefix): string`, `makeRepo(fixture: string): string`, `runCli(args: string[], {cwd, env, input?}): {code, stdout, stderr}` (spawns `node bin/ontology.mjs`).

- [ ] **Step 1: Write failing test** `tests/cli.test.mjs`: `version prints plugin.json version` — `runCli(['--version'])` → code 0, stdout trimmed equals `plugin.json` version; `unknown command exits 2` — `runCli(['nope'])` code 2, stderr contains `unknown command`.
- [ ] **Step 2: Run** `node plugins/system-ontology/tests/run.mjs` — Expected: FAIL (cli missing).
- [ ] **Step 3: Implement.** `plugin.json`: name `system-ontology`, version `0.1.0`, description "Cross-repo system model for agents: blocks breaking or misplaced edits, plans multi-repo changes, and gates PRs on consumer approval.", author/license MIT/keywords as in ship-faster's manifest style. `tests/run.mjs`: same pattern as ship-faster (spawn `node --test` on `*.test.mjs`, temp `CLAUDE_PLUGIN_DATA`). CHANGELOG with `## [0.1.0] - Unreleased`. README stub (filled in Task 22). Marketplace entry with matching version/description.
- [ ] **Step 4: Run** tests → PASS; `node scripts/validate-repo.mjs` → `OK`. (It errors on "contributes nothing" until hooks exist; add `hooks/hooks.json` as `{"hooks":{}}` now — Task 14/17 fill it.)
- [ ] **Step 5: Commit** `feat(system-ontology): scaffold plugin and CLI entry`.

### Task 2: Core utilities (json, paths, git)

**Files:** Create `lib/json.mjs`, `lib/paths.mjs`, `lib/git.mjs`; Test `tests/utils.test.mjs`

**Interfaces:**
- `readJson(path, fallback?) => any` (throws `Error` with path in message if invalid and no fallback), `writeJsonStable(path, value) => void` (sorted keys, 2-space, `\n`, creates dirs), `sha256(text) => string`.
- `toPosix(p) => string`; `toRepoRelative(repoRoot, filePath) => string|null` (null when outside root; case-insensitive drive letter and separators on win32); `findRepoRoot(cwd) => string|null` (nearest dir containing `.git`); `gitDir(repoRoot) => string` (handles `.git` file for worktrees); `dataDir({env, pluginRoot, home}) => string` (same resolution as ship-faster `lib/state.mjs`: `CLAUDE_PLUGIN_DATA` if set and not containing `${`, else `<plugins dir>/data/system-ontology@<marketplace>`); `matchGlob(glob, posixPath) => boolean` (`**`, `*`, `?`, leading `/` anchors to root, a glob with no `/` matches basename anywhere).
- `git(args, {cwd, timeoutMs=8000}) => {ok, stdout, stderr, code}` (never throws); `showFile(cwd, ref, relPath) => string|null`.

- [ ] **Step 1: Write failing tests:** `writeJsonStable sorts keys` (`{b:1,a:{d:1,c:2}}` → text `'{\n  "a": {\n    "c": 2,\n    "d": 1\n  },\n  "b": 1\n}\n'`); `toRepoRelative handles backslashes and drive case` (root `C:\\Repo`, file `c:\\Repo\\api\\openapi.yaml` → `api/openapi.yaml` when `process.platform==='win32'`; on posix `/r/a/b` under `/r` → `a/b`; outside → `null`); `matchGlob` table: (`**/money/**`, `src/money/fmt.ts`)→true, (`src/**`, `src/a/b.ts`)→true, (`*.proto`, `proto/x.proto`)→true, (`/api/*.yaml`, `x/api/a.yaml`)→false; `dataDir prefers CLAUDE_PLUGIN_DATA`; `showFile returns null for missing path` (on `makeRepo('orders-svc')` — create a minimal `tests/fixtures/org/orders-svc/README.md` now).
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** the signatures above. `git` uses `spawnSync('git', args, {timeout})`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(system-ontology): core json, path, and git utilities`.

### Task 3: JSON Schema subset validator and schemas

**Files:** Create `lib/schema.mjs`, `schema/*.schema.json` (8 files listed in File Structure); Test `tests/schema.test.mjs`

**Interfaces:**
- `validate(doc, schema, {schemas?}) => {ok: boolean, errors: string[]}` supporting `type` (incl. arrays of types), `required`, `properties`, `additionalProperties:false`, `items`, `enum`, `pattern`, `minLength`, `const`, local `$ref` (`#/$defs/X`). Error strings are `"<json-pointer>: <message>"`.
- `loadSchema(name) => object` reads `schema/<name>.schema.json`.

Schema shapes (exact fields):
- **manifest**: `schemaVersion: 1`; `repo {id (kebab), url, kind: service|shared-lib|contracts|config|infra}`; `services[] {id, owners[], description?}`; `publishes[] {id (pattern ^[a-z0-9-]+/[a-z0-9-]+$), kind, service?, sources[], elements[], policy?, formerly[]?, source: extracted|manual}`; `consumes[] {contract, service?, uses[]?, source}`; `dependsOn[] {library?, ecosystem, package, service?, source}`; `libraries[] {id, packages[{ecosystem,name}], publicPaths[], apiFile?}`; `dataStores[] {id, kind, service}`; `owners[] {pattern, owners[]}`; `elementSchemas?` object (operation → referenced schema names, written by extractor).
- **config**: `{mapUrl: string, repoId: string, staleDays?: integer}`.
- **repos**: `[{id, url, host: github|gitlab|git, project?, defaultBranch?}]`.
- **teams**: `[{id, handle, host?, members?: string[]}]`.
- **glossary**: `{concepts: [{id, definition, aliases[], home?: {repo, path}}]}`.
- **rules**: `{canonicalHomes?: [{concept?, paths[], repo, repoPath?}], policies?: [{contract, policy}], duplication?: [{library, paths?[], fileNames?[], symbols?[]}]}`.
- **api**: `{symbols: [{name, kind: function|class|type|const, signature: string}]}`.
- **snapshot**: `{schemaVersion:1, generatedAt, mapCommit?, repos: {[id]: manifest}, consumerIndex: {[contractId]: [{repo, service?, uses?}]}, teams, glossary, rules, fetchErrors: [{repo, error, at}]}`.

- [ ] **Step 1: Write failing tests:** `valid manifest passes` (a literal minimal manifest); `bad contract id reported with pointer` (`publishes[0].id:"Orders"` → errors contains `/publishes/0/id`); `unknown top-level key rejected`; `enum enforced on policy`; `$ref resolves`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** validator and write the 8 schemas.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(system-ontology): schema validator and model schemas`.

### Task 4: YAML subset parser

**Files:** Create `lib/yaml.mjs`; Test `tests/yaml.test.mjs`

**Interfaces:** `parseYaml(text: string) => any`; throws `YamlUnsupportedError` (exported class, fields `line: number`, `construct: string`) for anchors/aliases (`&`, `*`), tags (`!`), multi-document (`---` after content), complex keys (`? `), flow mappings spanning lines.

Supported: block mappings and sequences (incl. `- key: v` sequence-of-maps), scalars (plain, single/double quoted with escapes, int/float/bool/null), flow sequences and single-line flow mappings, `|` and `>` block scalars (with `-`/`+` chomping), comments, CRLF.

- [ ] **Step 1: Write failing tests:** `parses openapi-shaped doc` (nested paths/responses/`$ref` strings → deep-equal expected object); `CRLF equals LF` (same doc with `\r\n` deep-equals); `quoted keys like "/orders/{id}"`; `block scalar keeps newlines`; `anchors throw YamlUnsupportedError with line` (`a: &x 1` → `err.line===1`, `err.construct==='anchor'`).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement** (indentation-based line parser). **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(system-ontology): minimal YAML subset parser`.

### Task 5: OpenAPI extractor and diff

**Files:** Create `lib/extract/openapi.mjs`, `lib/diff/openapi.mjs`, `lib/diff/index.mjs` (types + `rollup`); fixture `tests/fixtures/org/orders-svc/api/openapi.yaml`; Test `tests/openapi.test.mjs`

**Interfaces:**
- `loadSpec(text, relPath) => object` (JSON if `.json`, else `parseYaml`); supports OpenAPI 3.x (`components.schemas`, `requestBody`) and Swagger 2 (`definitions`, `parameters[in=body]`).
- `extractOpenApi(spec) => {elements: string[], elementSchemas: {[op]: string[]}}` — `elementSchemas` maps each operation to schema names referenced transitively (request + responses).
- `diffOpenApi(oldSpec, newSpec) => Change[]`. Rules (rule ids are exact):
  - `removed-operation` (breaking), `added-operation` (additive);
  - schema property: `removed-field` (breaking), `type-changed` (breaking), `added-optional-field` (additive), `new-required-request-field` (breaking only when the schema is reachable from a request body; in response-only schemas a new required field is additive), `enum-narrowed` (breaking), `enum-widened` (additive for request-only schemas, breaking when reachable from responses);
  - each schema change's `affects` = operations whose `elementSchemas` include that schema.
- `rollup(changes) => classification` in `diff/index.mjs`: any breaking → `breaking`, else any additive → `additive`, else `neutral`.

- [ ] **Step 1: Write failing tests:** `extracts operations` (fixture → elements `['GET /orders/{id}','POST /orders']`); `elementSchemas transitive` (`GET /orders/{id}` → includes `Order`); table-driven `diff rules` — one case per rule id above, each built by mutating the fixture object (e.g. delete `Order.properties.currency` → one change `{rule:'removed-field', change:'breaking', element:'schema:Order.currency', affects:['GET /orders/{id}']}`); `added optional field is additive`; `swagger 2 definitions supported`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(system-ontology): OpenAPI extraction and breaking-change diff`.

### Task 6: Protobuf parser, extractor, diff

**Files:** Create `lib/extract/proto.mjs`, `lib/diff/proto.mjs`; fixture `tests/fixtures/org/billing-svc/proto/invoice.proto`; Test `tests/proto.test.mjs`

**Interfaces:**
- `parseProto(text) => {package: string|null, messages: {[name]: {fields: [{name, number, type, label: 'optional'|'repeated'|'required'|null}]}}, enums: {[name]: string[]}, services: {[name]: {rpcs: [{name, input, output}]}}}` — handles comments (`//`, `/* */`), nested messages (named `Outer.Inner`), `oneof` fields (flattened), `reserved` (ignored), CRLF.
- `extractProto(parsed) => {elements, elementSchemas}` — elements `rpc:Svc.Rpc` and `message:Name`; `elementSchemas[rpc]` = input/output messages transitively.
- `diffProto(oldParsed, newParsed) => Change[]` rules: `removed-rpc` (breaking), `added-rpc` (additive), `removed-field` (breaking), `field-renumbered` (breaking; same name, different number), `type-changed` (breaking), `renamed-field-source-breaking` (breaking; same number, different name; detail says "wire-compatible, breaks generated code"), `added-field` (additive), `removed-message` (breaking). `affects` = rpcs whose elementSchemas include the message.

- [ ] **Step 1: Write failing tests:** `parses fixture` (service `InvoiceService`, rpc `GetInvoice` input `GetInvoiceRequest`); `CRLF parse equals LF`; one test per diff rule id; `renamed field detail mentions wire-compatible`.
- [ ] **Step 2–4:** Run FAIL → implement → PASS.
- [ ] **Step 5: Commit** `feat(system-ontology): protobuf parsing and diff`.

### Task 7: JSON Schema and AsyncAPI extractor and diff

**Files:** Create `lib/extract/jsonschema.mjs`, `lib/diff/jsonschema.mjs`; fixtures `tests/fixtures/org/orders-svc/events/order-placed.schema.json`, `tests/fixtures/asyncapi/sample.yaml`; Test `tests/jsonschema.test.mjs`

**Interfaces:**
- `extractEvents(doc, relPath) => {elements, elementSchemas}` — standalone JSON Schema → one element `event:<title or file stem in PascalCase>`; AsyncAPI 2.x/3.x → one `event:<messageName>` per message under `components.messages` / channel messages.
- `diffEventSchemas(oldDoc, newDoc) => Change[]` — reuses the schema-property rules from Task 5 (export `diffSchemaProps(oldSchema, newSchema, {direction: 'request'|'response'|'both'}) => Change[]` from `lib/diff/openapi.mjs` and call it here). Events are treated as `direction:'response'` (consumers read them). Plus `removed-event` (breaking), `added-event` (additive).

- [ ] **Step 1: Write failing tests:** `standalone schema → event:OrderPlaced`; `asyncapi messages extracted`; `removed property in event is breaking`; `new required property in event is additive`.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5: Commit** `feat(system-ontology): event schema extraction and diff`.

### Task 8: Library API diff

**Files:** Create `lib/diff/libapi.mjs`; fixture `tests/fixtures/org/shared-money/api.json`, `src/money.ts`; Test `tests/libapi.test.mjs`

**Interfaces:**
- `extractLibApi(apiDoc) => {elements: string[]}` (`symbol:<name>`).
- `diffLibApi(oldDoc, newDoc) => Change[]` rules: `removed-symbol` (breaking), `signature-changed` (breaking; compares normalized signature strings, whitespace-collapsed), `added-symbol` (additive). `affects` = `[element]`.
- `classifyLibPathEdit() => DiffResult` returns `{classification:'unknown', changes:[], error:'no api.json; public path edits are treated as breaking'}` — used when a library has no `apiFile`.

- [ ] **Step 1–4:** tests `removed symbol breaking`, `whitespace-only signature change neutral`, `added symbol additive`, `no api.json → unknown` → FAIL → implement → PASS.
- [ ] **Step 5: Commit** `feat(system-ontology): library API diff`.

### Task 9: Dependency and CODEOWNERS extractors

**Files:** Create `lib/extract/deps.mjs`, `lib/extract/codeowners.mjs`; fixtures `orders-svc/package.json`, `orders-svc/CODEOWNERS`, `billing-svc/pom.xml`, `notify-svc/pyproject.toml`, `tests/fixtures/deps/{go.mod,build.gradle.kts,requirements.txt,app.csproj,Cargo.toml}`; Test `tests/deps.test.mjs`

**Interfaces:**
- `extractDeps(repoRoot) => [{ecosystem: 'npm'|'go'|'maven'|'gradle'|'pypi'|'nuget'|'cargo', package: string}]` — reads root-level files plus one level of subdirectories: `package.json` (dependencies, devDependencies, peerDependencies), `go.mod` (`require` lines and block), `pom.xml` (`<groupId>:<artifactId>` of `<dependency>`), `build.gradle`/`.kts` (`"group:artifact:ver"` strings), `requirements.txt` (name before specifier), `pyproject.toml` (`[project] dependencies` array and `[tool.poetry.dependencies]` keys), `*.csproj` (`PackageReference Include`), `Cargo.toml` (`[dependencies]` keys). Regex/line based; deduped and sorted.
- `parseCodeowners(text) => [{pattern, owners: string[]}]` — skips comments/blank, CRLF-safe; looks in `CODEOWNERS`, `.github/CODEOWNERS`, `docs/CODEOWNERS`, `.gitlab/CODEOWNERS`.

- [ ] **Step 1–4:** one test per ecosystem asserting the expected package string; `codeowners CRLF`; `codeowners location precedence (.github first)` → FAIL → implement → PASS.
- [ ] **Step 5: Commit** `feat(system-ontology): dependency and CODEOWNERS extraction`.

### Task 10: Repo extraction, manual merge, `extract` and `check`

**Files:** Create `lib/extract/index.mjs`; Modify `lib/cli.mjs`; fixtures `.ontology/manifest.json` + `.ontology/config.json` for all four fixture repos; Test `tests/extract.test.mjs`

**Interfaces:**
- `detectContracts(repoRoot) => [{kind, sources: [relPath]}]` — globs (via `matchGlob` over a recursive walk skipping `.git`, `node_modules`, `vendor`, `dist`, `build`): `**/openapi*.{yaml,yml,json}`, `**/swagger*.{yaml,yml,json}`, `**/*.proto`, `**/asyncapi*.{yaml,yml,json}`, `**/*.schema.json` (event). Files already listed in the manifest's `publishes[].sources` are used as-is regardless of name.
- `extractRepo(repoRoot, existing: Manifest|null) => {manifest, warnings: string[]}` — keeps every entry with `source:'manual'` untouched; regenerates `source:'extracted'` entries; contract ids for new contracts: `<repoId>/<file stem kebab-cased>`; existing extracted contracts keep id, `policy`, `formerly`; owners from CODEOWNERS; `dependsOn` only for packages matching a known library (from `existing.libraries`, or from the cached snapshot when available — accept `libraries: Library[]` via options `{knownLibraries}`); parse failures (incl. `YamlUnsupportedError`) become warnings naming file and line, and the contract keeps its previous elements.
- CLI `extract [--write] [--json]` (prints manifest, writes `.ontology/manifest.json` with `--write`); `check [--json]` → exit 1 with a list of differing fields when `extractRepo` output (ignoring manual entries) differs from the committed manifest; exit 0 otherwise.

- [ ] **Step 1: Write failing tests:** `extract orders-svc preserves declared contract ids` (fixture manifest pre-declares `orders-svc/orders-api` and `orders-svc/order-events` with their sources; assert both ids survive extraction); `new contract file gets stem id` (a new unlisted `api/admin-openapi.yaml` gets id `orders-svc/admin-openapi`); `manual consumes preserved`; `check passes on fresh extract`; `check fails after OpenAPI change` (add operation to file in a `makeRepo` copy → `runCli(['check'])` code 1, stdout names `orders-svc/orders-api` elements); `unsupported yaml becomes warning`.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5: Commit** `feat(system-ontology): repo extraction and drift check`.

### Task 11: Graph index

**Files:** Create `lib/graph.mjs`; Test `tests/graph.test.mjs` (uses a snapshot built in-test from the four fixture manifests via a helper `buildFixtureSnapshot()` added to `tests/helpers.mjs`)

**Interfaces:**
- `buildConsumerIndex(manifests: {[repoId]: Manifest}) => {[contractId]: [{repo, service, uses}]}` — resolves `consumes[].contract` through every contract's `formerly` to the current id.
- `buildIndex(snapshot) => Index` with methods:
  - `contract(id) => {contract, repo}|null` (accepts former ids);
  - `contractForSource(repoId, relPath) => contract|null`;
  - `consumersOf(contractId, affected?: string[]) => [{repo, service, uses, team: Team|null}]` — when `affected` is given, keeps consumers with no `uses` or whose `uses` intersects `affected`;
  - `teamFor(repoId, service?) => Team|null` (service owners → repo CODEOWNERS `*` owners → match `teams[].handle`);
  - `libraryById(id)`, `libraryForPackage(ecosystem, name)`, `libraryRepo(libId)`;
  - `policyFor(contractId) => policy` (rules.policies override → contract.policy → default `breaking-needs-consumer-ack`).

- [ ] **Step 1: Write failing tests:** `consumersOf orders-api` → `[billing-svc]`; `consumersOf order-events with affected ['event:OrderPlaced']` → billing-svc and notify-svc (notify has no `uses`); `affected narrows` (orders-api with `['POST /orders']` → `[]`); `former id resolves` (rename contract to `orders-svc/orders-http` with `formerly:['orders-svc/orders-api']`; billing still references old id → still listed); `teamFor` returns `@acme/billing`; `policy override from rules`.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5: Commit** `feat(system-ontology): graph index over snapshot`.

### Task 12: Host adapters

**Files:** Create `lib/hosts/github.mjs`, `lib/hosts/gitlab.mjs`, `lib/hosts/git.mjs`, `lib/hosts/index.mjs`; Test `tests/hosts.test.mjs`

**Interfaces** (every function takes `{fetchImpl = fetch, token, apiBase}`; plain-git takes `{gitImpl = git}`):
- `hostFor(repoEntry) => adapter` in `index.mjs`.
- `fetchManifest(repoEntry, opts) => Promise<{ok:true, manifest}|{ok:false, error}>` — GitHub: `GET {apiBase=https://api.github.com}/repos/{owner}/{repo}/contents/.ontology/manifest.json?ref={branch}` with `Accept: application/vnd.github.raw+json`; GitLab: `GET {apiBase=https://gitlab.com/api/v4}/projects/{urlencoded project}/repository/files/.ontology%2Fmanifest.json/raw?ref={branch}`; git: `git clone --depth 1 --branch {branch} {url} <tmp>` then read, temp removed.
- `approvals({repo, number}, opts) => Promise<string[]>` (usernames) — GitHub: `GET /repos/{o}/{r}/pulls/{n}/reviews`, latest review state per user, keep `APPROVED`; GitLab: `GET /projects/{p}/merge_requests/{iid}/approvals` → `approved_by[].user.username`; git: throws `HostUnsupportedError('approvals unavailable on plain git')`.
- `teamMembers(team, opts) => Promise<string[]>` — `team.members` if present; GitHub handle `@org/slug` → `GET /orgs/{org}/teams/{slug}/members` (paginated, `per_page=100`); GitLab handle `@group/sub` → `GET /groups/{urlencoded}/members/all`.
- `prLabelsAndBody({repo, number}, opts) => Promise<{labels: string[], body: string}>`.
- `createIssue({repo, title, body}, {execImpl}) => {ok, url|error}` — runs `gh issue create --repo owner/name --title --body` or `glab issue create -R group/name --title --description`; plain git → `HostUnsupportedError`.
- Owner/repo parsed from `repoEntry.url` (`https://github.com/o/r(.git)`, `git@github.com:o/r.git`) or `repoEntry.project` for GitLab.

- [ ] **Step 1: Write failing tests** with a fake `fetchImpl` recording requests: exact URL and headers for each GitHub/GitLab call above; `latest review wins` (APPROVED then CHANGES_REQUESTED for same user → not approved); pagination follows `Link: rel="next"`; `404 → {ok:false, error mentions 404}`; `plain git approvals throws HostUnsupportedError`; `parses ssh and https urls`.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5: Commit** `feat(system-ontology): GitHub, GitLab, and plain-git host adapters`.

### Task 13: Aggregation and map-repo templates

**Files:** Create `lib/aggregate.mjs`, `templates/map-repo/*` (incl. `.github/workflows/aggregate.yml`, `.gitlab-ci.yml`, `README.md`), fixture `tests/fixtures/org/system-map/*`; Modify `lib/cli.mjs`; Test `tests/aggregate.test.mjs`

**Interfaces:**
- `aggregate({mapDir, fetchManifest, now = () => new Date()}) => Promise<{snapshot, errors: string[]}>` — reads `repos.json`, `teams.json`, `glossary.json`, all `rules/*.json` (merged: arrays concatenated in filename order), validates each against its schema (invalid map files → errors, exit 1); fetches each repo's manifest; invalid or failed fetch → keeps the previous `snapshot.json` entry for that repo and appends `{repo, error, at}` to `fetchErrors`; builds `consumerIndex` via Task 11; validates the snapshot.
- CLI `aggregate --map <dir> [--write] [--json]` — tokens from env `GITHUB_TOKEN` / `GITLAB_TOKEN`; `--write` writes `snapshot.json`.
- `aggregate.yml`: on `schedule` (hourly), `workflow_dispatch`, `repository_dispatch` types `[ontology-manifest-changed]`; checks out the map repo; clones `carloluisito/claude-plugins` at a pinned tag `system-ontology-v0.1.0` (depth 1); runs `node claude-plugins/plugins/system-ontology/bin/ontology.mjs aggregate --map . --write`; commits `snapshot.json` if changed. Token secret name `ONTOLOGY_READ_TOKEN` (documented: GitHub App installation token or fine-grained PAT with Contents: read on listed repos and Members: read on org). `.gitlab-ci.yml` equivalent with `GITLAB_TOKEN` from a group access token (`read_api`, `read_repository`), triggered by schedule and pipeline trigger.

- [ ] **Step 1: Write failing tests:** `aggregates fixture org` (fake fetch returning fixture manifests → snapshot validates, `consumerIndex['orders-svc/order-events']` has 2 entries); `failed fetch keeps previous entry and records fetchErrors`; `invalid rules file fails with pointer`; `template workflow references pinned tag and ONTOLOGY_READ_TOKEN` (string assertions on the template file).
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5: Commit** `feat(system-ontology): snapshot aggregation and map-repo templates`.

### Task 14: Repo config, local cache, `sync`, SessionStart hook

**Files:** Create `lib/config.mjs`, `lib/cache.mjs`; Modify `lib/cli.mjs`, `hooks/hooks.json`; Test `tests/cache.test.mjs`

**Interfaces:**
- `loadRepoConfig(repoRoot) => {mapUrl, repoId, staleDays}|null` (validated; `staleDays` default 7).
- `mapCacheDir(mapUrl, {dataDirFn}) => string` = `<dataDir>/maps/<sha256(url).slice(0,16)>`.
- `syncMap(mapUrl, {timeoutMs = 8000}) => {ok, dir, commit, warning?}` — clone `--depth 1` if absent, else `git fetch --depth 1 origin` + `git reset --hard FETCH_HEAD` inside the cache dir only; on failure leaves existing cache and returns `ok:false` with warning. Local paths are valid `mapUrl`s (used by tests).
- `loadContext(cwd) => {repoRoot, repoId, config, snapshot, index, mapCommit, ageDays, stale, warnings[]}|null` — null when no repo root or no `.ontology/config.json`; snapshot read from cache (`ageDays` from snapshot `generatedAt`); if the working tree's `.ontology/manifest.json` exists it replaces `snapshot.repos[repoId]` and the consumer index is rebuilt; missing snapshot → `snapshot:null` with warning.
- CLI `sync [--hook]` — `--hook` reads hook JSON from stdin (uses `cwd`), prints nothing on success; prints `{"systemMessage": "..."}` when stale, unreachable, or `fetchErrors` non-empty; always exit 0.
- `hooks.json`: `SessionStart` matcher `startup|resume|clear|compact`, command `node "${CLAUDE_PLUGIN_ROOT}/bin/ontology.mjs" sync --hook`, timeout 10.

- [ ] **Step 1: Write failing tests:** `syncMap clones local map repo` (`makeRepo('system-map')` as url); `unreachable url returns ok:false within timeout and keeps cache` (sync once from good url, then sync with `mapUrl` pointing at a deleted dir and `timeoutMs:2000` → `ok:false`, elapsed < 3000ms, cache still has `snapshot.json`); `stale flagged after staleDays` (snapshot `generatedAt` 8 days ago → `stale:true`); `local manifest overrides snapshot entry`; `sync --hook outside repo prints nothing, exit 0`.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5: Commit** `feat(system-ontology): repo config, map cache, and session sync hook`.

### Task 15: Rules and meaning matching

**Files:** Create `lib/rules.mjs`, `lib/meaning.mjs`; Test `tests/rules.test.mjs`

**Interfaces:**
- `canonicalHomeFor(repoId, relPath, ctx) => {rule, repo, repoPath, concept}|null` — first `rules.canonicalHomes` whose `paths` glob matches and whose `repo !== repoId`.
- `duplicationFor(repoId, relPath, ctx) => {library, matched: 'path'|'fileName'}|null` — path/fileName patterns of libraries not owned by `repoId`.
- `extractDeclarations(content, relPath) => string[]` — top-level declared names via regexes for: JS/TS (`function`, `class`, `const/let` at column 0, `export` forms, `interface`, `type`), Python (`def`, `class` at column 0), Go (`func`, `type`), Java/Kotlin/C# (`class`, `interface`, `record`, `fun`), Rust (`fn`, `struct`, `enum`, `trait`), plus the file stem.
- `newDeclarations(oldContent|null, newContent, relPath) => string[]`.
- `terms(name) => string[]` — split camelCase/PascalCase/snake/kebab, lowercase, naive singularize (`ies→y`, trailing `s` dropped when length > 3).
- `matchMeaning(repoId, names: string[], ctx) => [{kind: 'concept'|'symbol', id, home: {repo, path}|null, via: string}]` — symbol matches: exact name in another repo's library `api.json` symbols or duplication `symbols`; concept matches: any term equals a concept id or alias term, and concept home repo ≠ `repoId`. Deduped by `id`.

- [ ] **Step 1: Write failing tests:** `canonical home for orders-svc src/money/format.ts → shared-money`; `no home inside shared-money itself`; `extractDeclarations` table (one per language family); `newDeclarations only returns added`; `formatMoney symbol matched`; `currencyUtils matches concept money via currency`; `unrelated names match nothing` (`OrderController`).
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5: Commit** `feat(system-ontology): canonical-home, duplication, and meaning matching`.

### Task 16: `impact`, `where`, `ask`, and acknowledgement records

**Files:** Create `lib/diff/index.mjs` additions, `lib/impact.mjs`, `lib/where.mjs`, `lib/ask.mjs`, `lib/acks.mjs`; Modify `lib/cli.mjs`; Test `tests/impact.test.mjs`

**Interfaces:**
- `diffContract(contract, kindLoader: {oldText, newText, relPath, apiDocs?}) => DiffResult` in `diff/index.mjs` — dispatches by kind; parse error on new text → `{classification:'unknown', error}`; parse error on old text → diff against empty (everything additive) with `error` set.
- `impactForFile(ctx, relPath, {newText?, base = 'HEAD'}) => ImpactReport|null` — `ImpactReport = {contractId, kind, policy, classification, changes, consumers: [{repo, service, team}], snapshot: {commit, ageDays, stale}}`; old text from `showFile(repoRoot, base, relPath)`, new text from `newText` or disk; consumers via `consumersOf(id, union of changes.affects)` when classification is breaking/unknown (unknown → all consumers). For library public paths without `apiFile` → unknown.
- `impactForWorkingTree(ctx) => ImpactReport[]` — every contract source changed vs `HEAD` (`git diff --name-only HEAD`).
- `where(ctx, query: string) => {repo, path, reason, concept?}|null` — query may be a path (canonical-home/duplication rules) or free text (meaning match over `terms`).
- `ask(ctx, question) => {answer: object}` supporting patterns: `consumers of <contract|event>`, `what does <repo|service> depend on`, `who owns <repo|path>`, `what is <term>`; otherwise returns `{answer: null, hint: 'supported: ...'}`.
- `acks.mjs`: `recordAck(repoRoot, relPath, kind: 'impact'|'where'|'meaning:<id>')`, `hasAck(repoRoot, relPath, kind, {ttlHours = 12}) => boolean`. Stored at `<gitDir>/system-ontology/acks.json`. (Deviation from spec's "session state": keyed by checkout + TTL because skills run the CLI via Bash without a session id.)
- CLI: `impact [path|contractId] [--json]` (no arg → working tree; records `impact` ack per file); `where <query> [--json]` (records `where` ack when query is a path); `ask <question...> [--json]`. Human output always ends with `snapshot <commit7> (<n>d old)` and `STALE` when stale.

- [ ] **Step 1: Write failing tests** (on `makeRepo('orders-svc')` with a synced fixture map): `removing currency → breaking, consumers [billing-svc] with team @acme/billing`; `adding POST /orders/{id}/cancel → additive, no consumers listed`; `invalid YAML new text → unknown, all consumers`; `impact records ack, hasAck true, expired after ttl`; `where src/money/fmt.ts → shared-money`; `where "currency rounding" → shared-money via concept money`; `ask "consumers of OrderPlaced"` → billing-svc, notify-svc.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5: Commit** `feat(system-ontology): impact, where, ask commands`.

### Task 17: Guard hook

**Files:** Create `lib/guard.mjs`; Modify `lib/cli.mjs`, `hooks/hooks.json`; Test `tests/guard.test.mjs`

**Interfaces:**
- `applyEdit(toolName, toolInput, currentText|null) => {newText: string|null, isNewFile: boolean}` — `Write` → `content`; `Edit` → replace `old_string` (first, or all with `replace_all`); `MultiEdit` → sequential `edits`; `old_string` not found → `newText:null` (allow; the tool will fail itself); `NotebookEdit` → `newText:null` (path rules only).
- `evaluateGuard(hookInput, {loadContextFn = loadContext}) => {decision: 'allow'|'deny', reason?: string, message?: string}`; order:
  1. tool not in `Edit|Write|MultiEdit|NotebookEdit` → allow.
  2. `loadContext(hookInput.cwd)` null, or file outside repo → allow (no message).
  3. snapshot null → allow with `message` "system-ontology: no cached system map; edit not checked. Run /system-ontology:init or check .ontology/config.json".
  4. contract source: compute `newText`, `diffContract`; if classification `breaking|unknown`, `consumersOf(...)` non-empty, policy ≠ `free`, and `!hasAck(file,'impact')` → **deny**; reason (exact template): `"system-ontology: this edit is a <classification> change to contract <id> (policy <policy>). Consumers: <repo (team)>, .... Run `node \"${CLAUDE_PLUGIN_ROOT}/bin/ontology.mjs\" impact <relPath>` (or /system-ontology:impact), then /system-ontology:plan, before retrying."`. Additive/zero-consumer/free → allow with `message` one line naming contract and classification.
  5. canonical home or duplication path match and `!hasAck(file,'where')` → **deny** naming rule, target repo/path, and `where` command.
  6. meaning (only when `isNewFile` or `newDeclarations` non-empty): for each match without `hasAck(file,'meaning:<id>')` → record that ack, then **deny** with reason "…looks like <concept/symbol> whose home is <repo>/<path>. Run /system-ontology:where. If it belongs here, retry and say why in your reply." (Soft: the recorded ack lets the retry through.)
  7. otherwise allow.
  - Stale snapshot appends " (system map is <n> days old)" to any reason/message.
- CLI `guard` — reads hook JSON from stdin; deny → stdout `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":<reason>}}`; allow with message → `{"systemMessage": <message>}`; plain allow → no output. Any thrown error → `{"systemMessage":"system-ontology guard error: <msg> (edit allowed)"}`. Always exit 0.
- `hooks.json` adds `PreToolUse` matcher `Edit|Write|MultiEdit|NotebookEdit`, command `node "${CLAUDE_PLUGIN_ROOT}/bin/ontology.mjs" guard`, timeout 5.

- [ ] **Step 1: Write failing tests** (spawn `runCli(['guard'], {input: JSON.stringify(hookInput)})`): `breaking edit denied with consumer list`; `retry after impact ack allowed`; `additive edit allowed with message`; `free policy allowed`; `edit under src/money denied as wrong home`; `new file currencyFormat.ts soft-denied once then allowed`; `repo without .ontology → no output`; `file outside any git repo → no output`; `backslash Windows path resolves` (pass `file_path` with `\\` separators — on non-win32, build with `path.win32` only when platform is win32; else assert POSIX equivalent); `missing cache → systemMessage`; `corrupt snapshot.json → guard error systemMessage, exit 0`; `Edit with absent old_string → allow`.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5: Commit** `feat(system-ontology): PreToolUse guard hook`.

### Task 18: Cross-repo planner and plan execution

**Files:** Create `lib/plan.mjs`; Modify `lib/cli.mjs`; Test `tests/plan.test.mjs`

**Interfaces:**
- `buildPlan(ctx, {reports: ImpactReport[], where?: WhereResult[]}) => Plan` — `Plan = {steps: [{n, repo, role: 'canonical'|'publisher'|'consumer', action: string, files: string[], team: Team|null, dependsOn: number[]}], compatiblePath: boolean}`. Order: canonical/shared-library repos first (from `where` results or libraries the change touches), then the publishing repo, then consumers sorted by repo id. When any report is breaking, `compatiblePath:true` and the publisher step is split into three steps: (a) "add new <element> alongside old" in publisher, (b) one "migrate to new <element>" step per consumer, (c) "remove old <element>" in publisher depending on all (b) steps. `files` for consumers: paths in the consumer repo whose content references the element, only if the repo is found locally (see below); else `[]`.
- `findLocalRepo(repoId, {searchRoots}) => string|null` — scans each `searchRoot` (default: parent dir of current repo root) one level deep for a dir whose `.ontology/config.json` `repoId` matches.
- `executeStep(ctx, plan, n, {mode: 'branch'|'issue', searchRoots, execImpl}) => {ok, detail}` — `branch`: local repo found → `git switch -c ontology/<slug>` there (refuse if working tree dirty); `issue`: `createIssue` via host adapter with the step and plan as body; plain-git host → `{ok:false, detail:'issue drafting unavailable on plain git'}`. Never pushes.
- CLI `plan [--json]` (from `impactForWorkingTree`); `plan-exec <n> --mode branch|issue [--json]`.

- [ ] **Step 1: Write failing tests:** `breaking orders-api change plans compatible path` (steps: publisher add, billing migrate, publisher remove; `dependsOn` correct); `additive change plans publisher only`; `money change plans shared-money first`; `findLocalRepo finds sibling`; `executeStep branch creates branch in sibling, refuses dirty tree`; `issue mode on github calls gh with expected args` (fake `execImpl`); `issue on plain git returns unavailable`.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5: Commit** `feat(system-ontology): cross-repo planner and step execution`.

### Task 19: CI gate and service-repo CI templates

**Files:** Create `lib/ci.mjs`, `templates/ci/github-ontology.yml`, `templates/ci/gitlab-ontology.yml`; Modify `lib/cli.mjs`; Test `tests/ci.test.mjs`

**Interfaces:**
- `ciCheck(ctx, {base, head, host, pr: {repo, number}|null, hostOpts}) => Promise<{ok, results: [{contractId, classification, policy, status: 'pass'|'fail', reason}]}>` — runs drift check (Task 10) first (drift → fail); diffs each contract source changed between `base` and `head`; per breaking/unknown contract with consumers: `free` → pass; `breaking-forbidden` → fail; `ack-by-anyone` → pass if PR has label `ontology-ack` or body line `ontology-ack: <contractId>`; `breaking-needs-consumer-ack` → for each consuming team, pass only if some approver ∈ `teamMembers(team)`; reason lists missing teams. Plain-git host with needs-consumer-ack → fail with reason "approval acks unavailable on plain git; use ack-by-anyone or a first-class host". Host API failure → fail with the error (a gate must not silently pass).
- CLI `ci --base <ref> --head <ref> [--host github|gitlab|git] [--pr <n>] [--json]` — `--pr`/host default from env (`GITHUB_EVENT_PATH` PR number, `CI_MERGE_REQUEST_IID`); tokens `GITHUB_TOKEN`/`GITLAB_TOKEN`; exit 1 on any fail. Requires the cached map: in CI, `sync` first (template does this).
- `github-ontology.yml`: `on: pull_request` + `pull_request_review` (so approvals re-run it); clones pinned plugin tag; `sync`; `check`; `ci --base ${{ github.event.pull_request.base.sha }} --head ${{ github.sha }}`; on merge of a manifest change sends `repository_dispatch` to the map repo (secret `ONTOLOGY_DISPATCH_TOKEN`). `gitlab-ontology.yml` equivalent for merge request pipelines.

- [ ] **Step 1: Write failing tests** (fake host adapter): `needs-consumer-ack fails without billing approval, lists @acme/billing`; `passes with billing member approval`; `ack-by-anyone passes with label`; `ack-by-anyone passes with body line`; `breaking-forbidden fails even with approvals`; `additive passes`; `drift fails before diff`; `host error fails closed`; `plain git needs-consumer-ack fails with explanation`.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5: Commit** `feat(system-ontology): CI gate with consumer-team approvals`.

### Task 20: `init`

**Files:** Create `lib/init.mjs`; Modify `lib/cli.mjs`; Test `tests/init.test.mjs`

**Interfaces:**
- `initRepo(repoRoot, {mapUrl, repoId?, write}) => {manifest, config, prompts: string[]}` — `repoId` default: kebab-cased dir name; runs `extractRepo`; `prompts` lists things the user must confirm: consumption the extractors can't see ("Does this service call other services over HTTP or consume events? Add them under consumes"), contracts without `uses` declared, suggested duplication patterns from `api.json` when the repo is a shared lib. `write` → writes `.ontology/manifest.json` and `.ontology/config.json`.
- `scaffoldMap(targetDir) => string[]` — copies `templates/map-repo/` into an empty or non-existent dir (refuses non-empty); returns written paths. Never pushes.
- CLI `init --map <url> [--repo-id <id>] [--write] [--json]`; `init-map <dir>`.

- [ ] **Step 1–4:** tests `init drafts manifest and prompts without writing`; `--write creates both files valid against schemas`; `shared lib init suggests duplication symbols from api.json`; `scaffoldMap refuses non-empty dir` → FAIL → implement → PASS.
- [ ] **Step 5: Commit** `feat(system-ontology): init and map-repo scaffolding`.

### Task 21: MCP server

**Files:** Create `lib/mcp.mjs`, `.mcp.json`; Modify `lib/cli.mjs`; Test `tests/mcp.test.mjs`

**Interfaces:**
- CLI `mcp` starts a stdio server: newline-delimited JSON-RPC 2.0. Handles `initialize` (responds `protocolVersion` echoing the client's when it is one of `2025-06-18`, `2025-03-26`, `2024-11-05`, else `2025-06-18`; `capabilities: {tools: {}}`; `serverInfo {name:'system-ontology', version}`), `notifications/initialized` (no reply), `ping`, `tools/list`, `tools/call`. Unknown method → error `-32601`.
- Tools (all read-only, context from `process.cwd()` via `loadContext`): `consumers_of {contract: string, elements?: string[]}`, `impact_of {path?: string}` (no path → working tree), `canonical_home {query: string}`, `resolve_concept {term: string}`, `snapshot_info {}`. Results as `{content:[{type:'text', text: JSON.stringify(result, null, 2)}]}`; tool errors → `isError: true` with message. No context → every tool returns a text result explaining that the repo has no `.ontology/config.json`.
- `.mcp.json`: `{"mcpServers":{"system-ontology":{"command":"node","args":["${CLAUDE_PLUGIN_ROOT}/bin/ontology.mjs","mcp"]}}}`.

- [ ] **Step 1–4:** tests (spawn server, write lines, read lines): `initialize handshake`; `tools/list returns 5 tools with inputSchema`; `consumers_of order-events returns two`; `unknown method -32601`; `malformed JSON line → parse error -32700, server keeps running` → FAIL → implement → PASS.
- [ ] **Step 5: Commit** `feat(system-ontology): read-only MCP server`.

### Task 22: Skills, README, end-to-end test, release prep

**Files:** Create `skills/{impact,where,plan,ask,init}/SKILL.md`, `tests/e2e.test.mjs`; Modify `README.md` (plugin), `CHANGELOG.md`, repo `README.md`

**Interfaces:** Skills are invoked as `/system-ontology:<name>`. Each `SKILL.md` frontmatter: `name`, `description` (when to use, from spec C5), `argument-hint`, `allowed-tools: Bash(node *), Read` (plan and init also `Bash(git *)`, `Bash(gh *)`, `Bash(glab *)`). Bodies call `node "${CLAUDE_PLUGIN_ROOT}/bin/ontology.mjs" <cmd> --json` and say how to present results. Required behaviors:
- `impact`: run impact; present classification, changes, consumers by team, snapshot age; if breaking, end by offering `/system-ontology:plan`.
- `where`: run where; if home is another repo, tell the agent to move the change there (or to `plan`) rather than editing locally.
- `plan`: run plan; show steps; for each step that touches another repo, **ask the user per repo** before `plan-exec <n> --mode branch|issue`; never push, never open a PR without that approval.
- `ask`: run ask; if unsupported, fall back to `snapshot_info` + reading the snapshot.
- `init`: ask for map URL if `.ontology/config.json` absent; run `init` without `--write`, walk the user through `prompts`, then `--write`; offer `init-map` when no map exists; show the CI template paths to copy.

README sections (required by CONVENTIONS): what it does; install; setup (map repo, tokens and exact scopes per host, CI templates); commands and skills; how the guard decides (the 7 steps); network calls (exact list from Global Constraints); failure modes (no map, stale map, unreachable remote, unsupported YAML constructs, plain-git limitations, guard errors → allow); uninstall.

- [ ] **Step 1: Write failing e2e test** `tests/e2e.test.mjs`: build fixture org as git repos side by side in one temp dir; scaffold and aggregate the map with a local-path fake fetch; `sync`; in `orders-svc` remove `Order.currency` → `check` exit 1 → `extract --write` → `guard` denies an Edit of `api/openapi.yaml` naming billing-svc → `impact api/openapi.yaml` lists billing-svc → `guard` now allows → `plan --json` has 3 steps with compatible path → `plan-exec 2 --mode branch` creates `ontology/*` branch in sibling `billing-svc`.
- [ ] **Step 2: Run** → FAIL only where wiring is missing; fix wiring.
- [ ] **Step 3: Write skills and README;** test `skills have valid frontmatter` (parse each SKILL.md frontmatter, assert `name` matches dir and `description` ≥ 20 chars).
- [ ] **Step 4: Run** `node plugins/system-ontology/tests/run.mjs`, `node scripts/validate-repo.mjs`, `node scripts/run-plugin-tests.mjs` → all PASS / `OK`.
- [ ] **Step 5: Manual check per CONVENTIONS:** `/plugin marketplace add <abs path to this checkout>`, `/plugin install system-ontology@carloluisito-plugins` in a scratch copy of the fixture org; trigger the guard with a real Edit; run each skill once. Record what was checked in the PR body.
- [ ] **Step 6: Commit** `feat(system-ontology): skills, docs, and end-to-end coverage`.
