# system-ontology — design

Date: 2026-11-27. Status: draft for approval.

## Intent

In a multi-repo / microservice company, a coding agent sees only the repo it is
in. Two failures follow, and they are the reason this plugin exists:

1. **Blast radius** — a change in one service breaks consumers in repos the agent
   never looked at (renamed field, changed event payload, changed endpoint).
2. **Wrong home** — the agent changes the repo it is in when the change belongs
   in a shared repo (shared library, contract/schema repo, shared config),
   producing duplication, drift, or patched copies of shared code.

Related failures in scope: the same concept named differently across services
(customer / account / `customer_id`), not knowing which team owns what, not
knowing which repo is authoritative for a definition.

The idea comes from "ontology" as used by Palantir/Databricks for agentic AI: a
shared, machine-readable model of what exists, what it means, how things relate,
and what actions are allowed. Here the "business" is the software system itself.

## Goals

- Before an agent edits a contract or a shared concept, it knows who consumes it
  and which repo is the right home for the change.
- Breaking contract changes are detected (old vs new contract diff), not guessed.
- The agent can produce and, with per-repo approval, start a cross-repo change in
  dependency order (shared repo first, then consumers).
- The same checks gate human pull requests in CI, so the model is enforced for
  everyone, not only agents.
- Works for any team: any language, any mix of HTTP / gRPC / events / shared
  packages, and with most of the org's repos not cloned locally.

## Non-goals

- Not a service catalog UI or developer portal (Backstage territory).
- Not a runtime dependency tracer (no traffic analysis, no APM integration).
- Not a code search engine across the org.

## Anti-goals (failure even if it "works")

- A guard that blocks so often or so wrongly that teams disable it. False
  positives are worse than misses; every block must name the exact rule and the
  exact consumers that caused it.
- A model that silently drifts from the code. Stale facts presented confidently
  are worse than no facts.
- Breaking the user's session: hooks and the MCP server must degrade to "allow,
  with a warning" when the model is missing, stale, or malformed.
- Any hosted service, telemetry, or undisclosed network call.

## Constraints

- Lives in this marketplace as `plugins/system-ontology/`, following
  `CONVENTIONS.md`: plugin manifest, README, CHANGELOG, `tests/run.mjs`,
  zero runtime dependencies (plain Node ≥ 20).
- Git is the only shared infrastructure. The model is files in git, reviewed by PR.
- Network use is limited to `git fetch` of the central map repo and optional `gh`
  calls the user approves; both disclosed in the README.
- Hosts: GitHub and GitLab are first-class (aggregation triggers, PR/MR
  drafting, approval-based acks, CI templates for Actions and GitLab CI). Any
  other git host is supported via plain git: aggregation by `git clone` with
  whatever credential the CI provides, plus guard, impact, and plan; PR drafting
  and approval-based acks are unavailable there and the CLI says so.
- Hook paths use `${CLAUDE_PLUGIN_ROOT}`; hooks read only the local cache, never
  the network.

## Approaches considered

- **A1 Central map repo only.** One repo holds every service's model; extractors
  propose updates by PR. Single place to read, but facts drift because code and
  its description change in different repos.
- **A2 Per-repo manifests + aggregated snapshot (chosen).** Each repo describes
  itself next to its code, kept honest by a CI drift check; a CI job aggregates
  all manifests into a snapshot in a central map repo, which also holds the
  org-wide rules no single repo can declare. Chosen because "who consumes this"
  is per-service (belongs with the code) while "where does this belong" is
  org-wide (belongs centrally).
- **A3 Derive on demand.** Scan cloned repos and use code search at query time.
  Zero setup, but blind to uncloned repos and cannot know canonical homes or
  meaning. Rejected.

Guard behaviour, chosen: **stop and plan** — the hook blocks the risky edit and
routes the agent through impact analysis and a cross-repo plan. (Alternatives
rejected: warn-only, which is easily ignored; stop-only, which detects but does
not help fix.)

## Design

### C1 Schema

Entity types:

| Type | Key fields |
|---|---|
| `Service` | id, repo, owners, description |
| `Repo` | id, url, kind (`service` / `shared-lib` / `contracts` / `config` / `infra`) |
| `Contract` | id, kind (`http` / `grpc` / `event` / `lib-api`), source file(s), version, change policy |
| `SharedLibrary` | id, repo, package name(s) per ecosystem |
| `DataStore` | id, kind, owning service |
| `Team` | id, members or handle |
| `Concept` | id, definition, aliases, canonical home (repo + path) |

Relations: `publishes`, `consumes` (Service→Contract), `depends-on`
(Service→SharedLibrary), `owns` (Team→Repo/Service, Service→DataStore),
`canonical-home-of` (Repo→Concept), `aka` (Concept aliases per repo).

Rules:
- **change policy** per Contract: `breaking-needs-consumer-ack` (default),
  `breaking-forbidden`, `free`.
- **canonical home**: a Concept or path glob whose edits belong in a named repo
  (e.g. "money formatting lives in `shared-payments/src/money`").
- **duplication guard**: hand-written patterns in the map repo's `rules/` that
  indicate a local copy of shared code (path globs, file names, or symbol names
  a shared library owns). `init` suggests patterns from a library's `api.json`
  when one exists.

Identity and granularity (builder-check call): every Contract has a global id
`<repo-id>/<contract-name>`, assigned by the publishing repo's manifest. Renames
are recorded as `formerly: [ids]` on the contract so consumer references keep
resolving. Consumers reference a contract id and may optionally list the
operations / messages / event types they use. Impact narrows to consumers whose
declared usage touches a changed element; consumers without declared usage are
treated as using the whole contract (safe default, and `init` prompts to declare
usage to cut noise).

Format: JSON validated by a bundled JSON Schema (zero-dependency validator in the
CLI). JSON over YAML keeps the plugin dependency-free; the manifest is mostly
generated, so hand-editing cost is low.

### C2 Per-repo manifest

`.ontology/manifest.json` in each repo describes that repo only: its services,
the contracts it publishes (with source paths), contracts it consumes, shared
libraries it depends on, owners.

Extractors fill it from artifacts that exist:
- HTTP: OpenAPI 3.x / Swagger 2 (JSON or YAML — YAML read via a minimal
  built-in subset parser sufficient for OpenAPI; unsupported constructs reported,
  not guessed).
- gRPC: `.proto` files (messages, fields, services, rpcs).
- Events: AsyncAPI and standalone JSON Schema files.
- Dependencies: `package.json`, `go.mod`, `pom.xml`, `build.gradle(.kts)`,
  `requirements.txt` / `pyproject.toml`, `*.csproj`, `Cargo.toml` — matched
  against SharedLibrary package names from the snapshot.
- Ownership: `CODEOWNERS`.

Consumption that cannot be detected (e.g. an HTTP client calling another service
by URL) is declared by hand in the manifest; extractors never overwrite
hand-declared entries (they are marked `"source": "manual"`).

Drift check: `ontology check` re-runs extractors and fails if the result differs
from the committed manifest (e.g. an OpenAPI file changed but the manifest did
not). Runs in CI and on demand locally.

### C3 Central map repo

One repo per org (name configurable; default `system-map`) containing:
- `snapshot.json` — aggregate of every repo's manifest, plus a computed
  consumer index (Contract → consuming services). Written only by CI.
- `rules/` — hand-authored org-wide rules: canonical homes, change-policy
  overrides, duplication guards.
- `glossary.json` — Concepts and their aliases.
- `repos.json` — the list of repos to aggregate.

Aggregation: a CI job in the map repo (template shipped by the plugin) fetches
each listed repo's `.ontology/manifest.json` at its default branch, validates,
merges, and commits `snapshot.json`. Triggered on schedule and, after a manifest
change, by `repository_dispatch` (GitHub) or a pipeline trigger (GitLab) from
service repos' CI. Reading private repos needs an org-scoped read token (GitHub
App or fine-grained token; GitLab group token); the templates document setup.
A repo that fails to fetch keeps its previous snapshot entry and is listed in
`snapshot.json` under `fetchErrors`, so staleness is visible, not silent.

Local cache: the plugin keeps a shallow clone of the map repo under the user's
Claude data directory, refreshed at session start (`git fetch`, timeout-bounded,
failure is non-fatal). Every answer states the snapshot's commit and age; a
snapshot older than a configurable threshold (default 7 days) is flagged stale.
The working repo's own uncommitted manifest overrides its snapshot entry, so
local changes are seen immediately.

### C4 Guard hook

A `PreToolUse` hook on `Edit`, `Write`, `MultiEdit` (and `NotebookEdit`). It
resolves the target file to the current repo and checks, using the cache only:

1. Is the file a source of a published Contract? → compute consumers.
2. Does the path match a canonical-home rule pointing at another repo?
3. Does the path match a duplication guard?

For case 1 the hook applies the proposed edit to an in-memory copy and runs the
C5 diff; it blocks only when the change is breaking (or unclassifiable) and the
contract has at least one consumer and a policy other than `free`. Additive
edits, zero-consumer contracts, and `free` contracts pass with a one-line note.

If none match: allow silently. If one matches: block with a message naming the
rule, the contract or concept, the consumers (service, repo, owning team), and
the required next step (run `impact`, then `plan`). The block is lifted for that
file for the rest of the session once the agent has produced an impact report
for it (recorded in a session state file), so the guard costs one detour per
contract, not one per edit.

Meaning check (in addition to path rules): when an edit creates a new file or
new top-level symbols, the hook extracts identifiers and terms from the new
content and matches them against glossary concepts and aliases and shared
library symbols (`api.json` / duplication patterns). A match whose canonical
home is another repo does not hard-block; it returns a prompt requiring the
agent to run `where` and either move the change or state why it stays local.
Path-rule matches remain hard blocks.

Failure handling: missing cache, unparsable snapshot, or hook error → allow with
a one-line warning. Never block on the plugin's own failure.

### C5 Impact and cross-repo planning

Skills (thin wrappers over the CLI, so behaviour is testable):

- **`/ontology impact [file|contract]`** — diffs the contract's committed version
  against the working copy and classifies each change as breaking / additive /
  neutral. Rules per kind:
  - OpenAPI: removed path/operation, removed or renamed field, type change,
    new required request field, narrowed enum → breaking; added optional field,
    new operation → additive.
  - Proto: removed/renumbered field, type change, removed rpc → breaking; new
    field number, new rpc → additive (renames flagged as wire-compatible but
    source-breaking).
  - JSON Schema / AsyncAPI: same shape rules as OpenAPI schemas.
  - `lib-api`: the library declares its public surface in a committed
    `api.json` (exported symbols with signatures, produced by the ecosystem's own
    tooling, e.g. API Extractor, `go doc`, or hand-written); diff rules: removed
    symbol or changed signature → breaking, new symbol → additive. Without an
    `api.json`, edits to the library's declared public paths are classified
    `unknown` and treated as breaking.
  Output: changes, affected consumers with owning team, and the contract's
  change policy.
- **`/ontology where <description or path>`** — answers which repo a change
  belongs in, from canonical-home rules and the glossary (resolves aliases, so
  "account" finds the `customer` concept).
- **`/ontology plan`** — builds an ordered cross-repo plan: canonical/shared repo
  first, then publishers, then consumers in dependency order; for breaking
  changes, proposes the compatible path (add new field → migrate consumers →
  remove old) before the breaking one. Each step names the repo, files likely
  touched, and owning team.
- **Executing the plan** — for each step, with the user's approval per repo: if
  the repo is cloned locally, create a branch and make the change there; if not,
  and `gh` (GitHub) or `glab` (GitLab) is available, draft a PR/MR or issue in that repo with the plan step as
  its body. Never pushes or opens anything without per-repo approval.
- **`/ontology ask <question>`** — free-form questions against the model ("who
  consumes `OrderPlaced`?", "what does billing depend on?").

### C6 Interfaces

- **CLI** (`bin/ontology.mjs`, plain Node, zero deps) — the single
  implementation: `init`, `extract`, `check`, `aggregate`, `impact`, `where`,
  `plan`, `ask`, `sync`. Skills, hooks, MCP server, and CI all call it.
- **MCP server** (stdio, bundled, declared in `.mcp.json`) — exposes read-only
  query tools (`consumers_of`, `impact_of`, `canonical_home`, `resolve_concept`,
  `snapshot_info`) so any agent or MCP client can use the model.
- **CI** — a GitHub Actions workflow template (and documented generic command for
  other CI systems) that runs `ontology check` and `ontology impact --ci` on PRs.
  A breaking change under `breaking-needs-consumer-ack` fails the check until a
  member of each affected consuming team has approved the PR. CI reads PR/MR
  approvals via the host API and maps approvers to teams using the snapshot's
  `Team` entries (team handles, members, `CODEOWNERS`). Requires a CI token with
  read access to org teams; the template documents it. A lighter policy,
  `ack-by-anyone`, accepts a PR label or a body line naming the contract, for
  low-stakes contracts. Humans are held to the same rule as agents.

### Bootstrap

`/ontology init`:
- In a service repo: runs extractors, drafts `.ontology/manifest.json`, shows it
  for review, and asks the user to confirm hand-declared consumption the
  extractors could not see.
- If no map repo is configured: offers to scaffold one (`repos.json`,
  `rules/`, `glossary.json`, aggregation workflow) — locally, for the user to
  push themselves.
- Writes `.ontology/config.json` (map repo URL, stale threshold) in the repo,
  committed, so the hook knows which map applies per repo. Users in several orgs
  get one cached map per URL; repos without `.ontology/` are ignored by the
  guard entirely.

## Plugin layout

```
plugins/system-ontology/
  .claude-plugin/plugin.json
  README.md  CHANGELOG.md
  bin/ontology.mjs            CLI entry
  lib/                        schema, validator, extractors, diff, graph, planner
  schema/*.schema.json
  skills/                     impact, where, plan, ask, init
  hooks/hooks.json            PreToolUse guard → bin/ontology.mjs guard
  .mcp.json                   stdio MCP server → bin/ontology.mjs mcp
  templates/                  map-repo scaffold, CI workflows
  tests/run.mjs               plus fixture repos under tests/fixtures/
```

## Testing

- Fixture org: 4–5 small fixture repos (two services over HTTP, one event
  publisher/consumer pair over AsyncAPI, one gRPC pair, one shared library in two
  ecosystems) plus a fixture map repo.
- Unit tests per extractor and per diff rule (each breaking/additive case above).
- Guard tests: allow / block / degrade-on-missing-cache / degrade-on-error.
- End-to-end: change a contract in a fixture repo → `check` fails → `impact`
  names the right consumers → `plan` orders steps correctly.
- Manual: install from a local marketplace checkout and use it on the fixture
  org, per `CONVENTIONS.md`.

## Left to the builder

- Internal module boundaries within `lib/`, CLI flag names, exact message text.
- The minimal YAML subset parser's scope, as long as unsupported input is
  reported rather than misread.
- Session state file location and format.
