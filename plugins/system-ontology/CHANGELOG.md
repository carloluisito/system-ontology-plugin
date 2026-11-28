# Changelog

All notable changes to this plugin are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added
- Plugin icon at `.claude-plugin/icon.png`.

### Changed
- Hooks use the `command` plus `args` form, so Claude Code starts `node` directly instead of parsing a one-line shell command.

## [0.1.0] - Unreleased

### Added
- `ontology` CLI (plain Node, no dependencies): `init`, `init-map`, `extract`, `check`, `sync`, `impact`, `where`, `ask`, `plan`, `plan-exec`, `aggregate`, `ci`, `guard` and `mcp`.
- Per-repo `.ontology/manifest.json` with extractors for OpenAPI 3.x and Swagger 2 (JSON and YAML), proto, AsyncAPI, JSON Schema, library `api.json`, dependency files, and `CODEOWNERS`, plus a drift check.
- Contract diffing that classifies changes as breaking, additive, neutral or unknown, for HTTP, gRPC, event and library contracts. A schema type that widens a request-only schema (gaining `null`, `integer` to `number`) is additive, and one that narrows a response-only schema (`number` to `integer`) is neutral.
- Central map repo model: `snapshot.json` aggregated by CI from `repos.json`, with rules, glossary and teams, a scaffold (`init-map`) and aggregation workflows for GitHub and GitLab. A manifest whose repo id or contract ids do not belong to its `repos.json` entry is rejected as a fetch error. An aggregation that changes nothing keeps the previous timestamp for up to 24 hours, so the hourly job does not churn commits.
- Local map cache refreshed at session start, with staleness and fetch-error reporting. Every `--json` query answer and every MCP tool result states the snapshot commit, age, staleness and fetch-error count.
- `PreToolUse` guard hook that blocks breaking edits to contracts with consumers, edits that belong in another repo, and edits that duplicate shared concepts or symbols; impact and location reviews lift the block for 12 hours. A blocked contract edit is kept as a pending proposal so `impact`, `plan` and `impact_of` report on it before it reaches disk; impact reports list affected consumers and `allConsumers`.
- Skills `/system-ontology:impact`, `where`, `plan`, `ask` and `init`.
- Cross-repo plans in dependency order with a compatible path for breaking changes; `plan-exec` creates a local branch or files an issue through `gh` or `glab`, only with per-repo approval.
- Read-only MCP server with `consumers_of`, `impact_of`, `canonical_home`, `resolve_concept` and `snapshot_info`.
- CI gate for GitHub Actions and GitLab CI: manifest drift check and consumer-team approval, label or body acknowledgement, or forbidden, per contract policy. It reads the map config from the base ref and stays inactive when the base has none, judges each change by the base manifest's contract ids and the stricter of the base and head policy, and fails a PR that changes an existing contract's id, policy or formerly.
- Plain git host support for map, guard, impact and plan.
- End-to-end test over a fixture org of real git repositories.
