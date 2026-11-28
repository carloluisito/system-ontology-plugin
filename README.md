# system-ontology

A Claude Code plugin for companies whose system is spread across many repositories (microservices, shared libraries, event-driven services). It gives the coding agent a map of the whole system, so that while it works in one repo it still knows who depends on what it is changing, and where a change belongs.

## The problem

An agent working in one repository only sees that repository. In a multi-repo system that causes two failures:

- **It breaks consumers it cannot see.** It removes a field from an OpenAPI spec, renames a proto message, or changes a shared library's function, and services in other repos break after merge.
- **It fixes things in the wrong place.** It patches a local copy of logic that belongs in a shared library or another service, so the same concept now lives in two places and drifts.

Humans make the same mistakes, so the plugin also holds pull requests to the same rule in CI.

## How it works

1. **Each repo describes itself** in `.ontology/manifest.json`: the contracts it publishes (HTTP APIs, gRPC, events, library APIs), what it consumes, the shared libraries it depends on, and who owns it. The plugin drafts this from your OpenAPI, proto, AsyncAPI and JSON Schema files, dependency files and `CODEOWNERS`; you review and commit it.
2. **A central map repo** lists your repos, teams, glossary and org rules (for example "money formatting lives in `shared-money`"). A scheduled CI job collects every manifest into one `snapshot.json`: the map of the system.
3. **The plugin uses that map** in every Claude Code session:
   - **Before an edit is written**, a hook checks it. A breaking change to a contract that other teams consume, or code that duplicates something a shared library owns, is stopped, and the agent is told what would break and where the change belongs.
   - **Skills** (`/system-ontology:impact`, `where`, `plan`, `ask`, `init`) report the blast radius, name the right repo for a change, and build an ordered plan across repos (for example: add the new field in the provider, update each consumer, then remove the old field).
   - **An MCP server** lets the agent query the map directly.
4. **A CI gate** in each service repo fails a pull request that breaks a contract until the consuming teams approve it. It works for agents and humans alike.

Everything is plain files in git. There is no hosted service, no telemetry, and no npm dependencies. It supports GitHub, GitLab and plain git hosts.

## Install

```
/plugin marketplace add carloluisito/system-ontology-plugin
/plugin install system-ontology@system-ontology
```

Requires Node 20 or newer and git. Restart Claude Code after installing. Repos without `.ontology/config.json` are ignored, so installing it changes nothing until you set a repo up.

Setup (the map repo, each service repo, CI templates and tokens), every command, and what is stored where are documented in [`plugins/system-ontology/README.md`](./plugins/system-ontology/README.md).

## Repository layout

```
.claude-plugin/marketplace.json   the marketplace catalog
plugins/system-ontology/          the plugin: hooks, skills, MCP server, CLI, CI templates, tests
```

## Develop

```
node plugins/system-ontology/tests/run.mjs
```

The CI and map-repo templates clone this repository at the tag `system-ontology-v<version>`, so every release must push that tag.

## License

[MIT](./LICENSE)
