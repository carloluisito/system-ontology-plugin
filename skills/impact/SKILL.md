---
name: impact
description: Report which consumers a change to a published contract (OpenAPI, proto, event schema, shared library API) would break, with the diff classified as breaking, additive or neutral.
when_to_use: Use before editing or after editing a contract source file, when the guard blocks an edit and asks for an impact report, when asked who is affected by an API, event or library change, or when reviewing a diff that touches api, proto, schema or library public files.
argument-hint: "[file-or-contract-id]"
allowed-tools: Bash(node *), Read
---

# Impact

Arguments: $ARGUMENTS

Run the impact analysis. With no argument it covers every contract file changed in the working tree; with a file path or a contract id (`<repo-id>/<contract-name>`) it covers just that one.

```
node "${CLAUDE_PLUGIN_ROOT}/bin/ontology.mjs" impact "<argument>" --json
```

Put the argument in double quotes (escape any `"`, `---
name: impact
description: Report which consumers a change to a published contract (OpenAPI, proto, event schema, shared library API) would break, with the diff classified as breaking, additive or neutral.
when_to_use: Use before editing or after editing a contract source file, when the guard blocks an edit and asks for an impact report, when asked who is affected by an API, event or library change, or when reviewing a diff that touches api, proto, schema or library public files.
argument-hint: "[file-or-contract-id]"
allowed-tools: Bash(node *), Read
---

# Impact

Arguments: $ARGUMENTS

Run the impact analysis. With no argument it covers every contract file changed in the working tree; with a file path or a contract id (`<repo-id>/<contract-name>`) it covers just that one.

```
 and backtick), or leave it out entirely when none was given; never pass an empty string.

The output is a JSON array of reports (empty when no contract changed). Running this command also records that the impact was reviewed for each contract source file, which lifts the guard's block on that file for 12 hours.

Present, per report:

1. Contract id, classification (`breaking`, `additive`, `neutral` or `unknown`) and the contract's change policy.
2. The changes: each element, the rule that fired, and the detail.
3. Consumers grouped by owning team (repo, service, team handle).
4. The snapshot age. If it is stale or has fetch errors, say so, because consumers may be missing.

If the command exits non-zero, show its stderr message and stop. Typical causes: no `.ontology/config.json`, or no cached map (run `node "${CLAUDE_PLUGIN_ROOT}/bin/ontology.mjs" sync`).

`unknown` means the change could not be classified; treat it as breaking and say so.

If any report is `breaking` or `unknown` and has consumers, end by offering to run `/system-ontology:plan`. Do not start the plan unasked.
