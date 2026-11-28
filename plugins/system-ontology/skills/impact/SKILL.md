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

With no argument, run:

```
node "${CLAUDE_PLUGIN_ROOT}/bin/ontology.mjs" impact --json
```

With an argument, run the same command with the user's argument added as one double-quoted word before `--json`, for example `impact "api/openapi.yaml" --json`. Escape any double quote, `$` and backtick inside the quotes. Never pass an empty string.

The output is a JSON array of reports (empty when no contract changed). Running this command also records that the impact was reviewed for each contract source file, which lifts the guard's block on that file for 12 hours.

After the guard blocks an edit, the file on disk is unchanged. The report then diffs the blocked edit's proposed text and has `proposed: true`; say that it describes the blocked edit.

Present, per report:

1. Contract id, classification (`breaking`, `additive`, `neutral` or `unknown`) and the contract's change policy.
2. The changes: each element, the rule that fired, and the detail.
3. Affected consumers (`consumers`) grouped by owning team (repo, service, team handle). If `allConsumers` lists more, name the others as consumers of the contract that this change does not touch.
4. The snapshot age, from each report's `snapshot` (`commit`, `ageDays`, `stale`, `fetchErrors`). With no reports, the same object is on the stderr line `{"snapshot":...}`. If it is stale or `fetchErrors` is above 0, say so, because consumers may be missing.

If the command exits non-zero, show its stderr message and stop. Typical causes: no `.ontology/config.json`, or no cached map (run `node "${CLAUDE_PLUGIN_ROOT}/bin/ontology.mjs" sync`).

`unknown` means the change could not be classified; treat it as breaking and say so.

If any report is `breaking` or `unknown` and has consumers, end by offering to run `/system-ontology:plan`. Do not start the plan unasked.
