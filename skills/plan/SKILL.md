---
name: plan
description: Build an ordered cross-repo plan for the working-tree change (shared or canonical repo first, then publisher, then consumers), with the compatible path for breaking changes, and start steps in other repos only with per-repo approval.
when_to_use: Use after impact reports a breaking or unknown change with consumers, when a change belongs in another repo, or when asked to plan or coordinate a change across repos.
argument-hint: "[--search <dir>]"
allowed-tools: Bash(node *), Bash(git *), Bash(gh *), Bash(glab *), Read
---

# Plan

Arguments: $ARGUMENTS

`--search <dir>` (repeatable) names the directories that hold local clones of the other repos. The default is the parent directory of this repo. A clone is recognised by its `.ontology/config.json`.

Run the plan:

```
node "${CLAUDE_PLUGIN_ROOT}/bin/ontology.mjs" plan --json
```

For every `--search` directory in the arguments, add `--search` followed by that directory in double quotes before `--json`, for example `plan --search "../clones" --json`. Escape any double quote, `$` and backtick inside the quotes. With no `--search` argument, run it as shown.

The result has `steps` (`n`, `repo`, `role`, `action`, `files`, `team`, `dependsOn`), `compatiblePath` and `snapshot` (`commit`, `ageDays`, `stale`, `fetchErrors`). If the snapshot is stale or `fetchErrors` is above 0, say so, because consumers may be missing from the plan. If `steps` is empty, say there is nothing to plan. A contract edit the guard blocked is planned from its proposed text, even though the file on disk is unchanged.

Show the steps in order: number, repo, role (`canonical`, `publisher`, `consumer`), owning team, action, likely files, and what each depends on. For a breaking change the compatible path is add the new form, migrate consumers, then remove the old form.

## Starting steps in other repos

Never run `plan-exec` without asking the user first, one repo at a time. Never push, never open a pull request or merge request yourself.

For each step that touches a repo other than this one, ask the user which mode they want, or to skip it:

- `branch`: creates an `ontology/*` branch in the local clone and does nothing else. The clone must have a clean working tree. Steps in the current repo need a clean tree too, so commit or stash first.
- `issue`: files an issue in that repo with the step as its body, through `gh` (GitHub) or `glab` (GitLab). Unavailable on plain git hosts.

After approval, run:

```
node "${CLAUDE_PLUGIN_ROOT}/bin/ontology.mjs" plan-exec <n> --mode <branch|issue> --json
```

Add the same quoted `--search` flags, and replace `<n>` and the mode with the approved step and mode. Report the `detail` field. On failure, show it and ask the user how to proceed; do not retry with another mode on your own.

Do the edits for a branch step yourself only after the user asks for them. Pushing and opening pull requests stays with the user.
