---
name: where
description: Find which repo and path should own a change, from the map's canonical-home rules, duplication guards and glossary (aliases resolve, so "account" finds the "customer" concept).
when_to_use: Use before adding shared logic, a shared type or a concept that may already live in another repo, when the guard flags a file as duplicating shared code or a concept, or when asked where something belongs or who owns a definition.
argument-hint: "<path or description>"
allowed-tools: Bash(node *), Read
---

# Where

Arguments: $ARGUMENTS

```
node "${CLAUDE_PLUGIN_ROOT}/bin/ontology.mjs" where "$ARGUMENTS" --json
```

Keep the argument inside the double quotes. Escape any double quote, `---
name: where
description: Find which repo and path should own a change, from the map's canonical-home rules, duplication guards and glossary (aliases resolve, so "account" finds the "customer" concept).
when_to_use: Use before adding shared logic, a shared type or a concept that may already live in another repo, when the guard flags a file as duplicating shared code or a concept, or when asked where something belongs or who owns a definition.
argument-hint: "<path or description>"
allowed-tools: Bash(node *), Read
---

# Where

Arguments: $ARGUMENTS

```
node "${CLAUDE_PLUGIN_ROOT}/bin/ontology.mjs" where "$ARGUMENTS" --json
```

 and backtick inside the quotes so the shell does not expand them.

The result is the home (`repo`, `path`) with the `reason`, or `null` when the map names no home. Running it for a file path also records that the location was reviewed, which lifts the guard's block on that file for 12 hours.

Present the home, the reason, and the snapshot age. If the command exits non-zero, show its stderr message and stop.

- Home is another repo: tell the user the change belongs there. Move the change to that repo (or run `/system-ontology:plan` for a coordinated change) instead of editing the local copy. Do not patch a local duplicate.
- Home is this repo, or `null`: the change can stay here. If the guard flagged it, say in your reply why it stays local.
