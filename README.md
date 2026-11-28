# system-ontology

A Claude Code plugin that gives agents a model of a multi-repo system (contracts, consumers, shared libraries, canonical homes, owners). It blocks edits that would break consumers in other repos or that belong in a shared repo, plans cross-repo changes, and gates PRs in CI on consumer approval. Design: `docs/superpowers/specs/2026-11-27-system-ontology-design.md`.

## Install

```
/plugin marketplace add carloluisito/system-ontology-plugin
/plugin install system-ontology@system-ontology
```

From a local checkout, add the marketplace by its absolute path instead of the GitHub slug. Restart Claude Code after installing: hooks register at session start.

The plugin lives in [`plugins/system-ontology`](./plugins/system-ontology/README.md), which documents setup, the map repo, the CI templates, every command and skill, and what is stored where.

## Develop

Node 20 or newer and git. No npm dependencies.

```
node plugins/system-ontology/tests/run.mjs
```

The CI and map-repo templates clone this repository at the tag `system-ontology-v<version>`, so a release must push that tag.

## License

[MIT](./LICENSE)
