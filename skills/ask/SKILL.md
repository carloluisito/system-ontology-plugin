---
name: ask
description: Answer a question about the system model, such as who consumes a contract or event, what a service depends on, who owns a repo or path, or what a glossary term means.
when_to_use: Use when asked who consumes an API, event or library, what a service depends on, who owns something, or what a domain term or alias means across repos.
argument-hint: "<question>"
allowed-tools: Bash(node *), Read
---

# Ask

Arguments: $ARGUMENTS

```
node "${CLAUDE_PLUGIN_ROOT}/bin/ontology.mjs" ask "$ARGUMENTS" --json
```

Supported question forms:

- `consumers of <contract id or event name>` or `who consumes <...>`
- `what does <repo or service> depend on`
- `who owns <repo, service or path>`
- `what is <term>`

Keep the question inside the double quotes so the shell does not expand characters such as `?`. Escape any double quote, `---
name: ask
description: Answer a question about the system model, such as who consumes a contract or event, what a service depends on, who owns a repo or path, or what a glossary term means.
when_to_use: Use when asked who consumes an API, event or library, what a service depends on, who owns something, or what a domain term or alias means across repos.
argument-hint: "<question>"
allowed-tools: Bash(node *), Read
---

# Ask

Arguments: $ARGUMENTS

```
node "${CLAUDE_PLUGIN_ROOT}/bin/ontology.mjs" ask "$ARGUMENTS" --json
```

Supported question forms:

- `consumers of <contract id or event name>` or `who consumes <...>`
- `what does <repo or service> depend on`
- `who owns <repo, service or path>`
- `what is <term>`

 and backtick inside the quotes so the shell does not expand them.

The result has `answer`, or `answer: null` with a `hint` when the question is not supported or nothing matches.

Present the answer plainly, then the snapshot age. If the command exits non-zero, show its stderr message and stop.

If `answer` is null because the question form is unsupported, fall back to the map data itself. Call the MCP tool `snapshot_info` (commit, age, staleness, aggregation errors), or run `node "${CLAUDE_PLUGIN_ROOT}/bin/ontology.mjs" sync --json` for the same facts, then read the cached `snapshot.json` and answer from it. The cache is under the plugin data directory, `maps/<hash>/snapshot.json`, one directory per map URL; `$CLAUDE_PLUGIN_DATA` points at the data directory when set. Say that the answer came from reading the snapshot directly.
