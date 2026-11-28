# System map

Central map repo for the `system-ontology` plugin. CI aggregates every listed repo's `.ontology/manifest.json` into `snapshot.json`. Never edit `snapshot.json` by hand.

| File | Purpose |
| --- | --- |
| `repos.json` | Repos to aggregate: `id`, `url`, `host` (`github`, `gitlab`, `git`), optional `project`, `defaultBranch`. |
| `teams.json` | Teams: `id`, `handle`, optional `members`. |
| `glossary.json` | Concepts, their aliases, and an optional canonical home. |
| `rules/*.json` | Org-wide rules: `canonicalHomes`, `policies`, `duplication`. Files merge in filename order; arrays are concatenated. |
| `snapshot.json` | Generated. Manifests, consumer index, teams, glossary, rules, `repoHosts`, and `fetchErrors`. |

Replace the example content in each file, then enable the CI job for your host.

A repo that fails to fetch keeps its previous snapshot entry and appears under `fetchErrors` until it succeeds again. A repo removed from `repos.json` is dropped from the next snapshot.

Run locally (prints the snapshot; add `--write` to write `snapshot.json`):

```
node <plugin>/bin/ontology.mjs aggregate --map .
```

## GitHub

Workflow: `.github/workflows/aggregate.yml`. It runs hourly, on manual dispatch, and on `repository_dispatch` with type `ontology-manifest-changed`. It clones the plugin at the pinned tag `system-ontology-v0.1.0`, aggregates, and commits `snapshot.json` only when it changed.

Create the secret `ONTOLOGY_READ_TOKEN` (repository or org Actions secret). Use either:

- a GitHub App installation token, or
- a fine-grained personal access token

with these permissions:

- Repository permissions, Contents: Read, on every repo listed in `repos.json`.
- Organization permissions, Members: Read, on the org that owns the team handles.

The token is passed to the aggregate step only, as `GITHUB_TOKEN`, and is sent only to the GitHub API origin (`GITHUB_API_URL`, default `https://api.github.com`). The commit step uses the workflow's own token (`permissions: contents: write`). Do not protect the default branch against pushes from `github-actions[bot]`.

To trigger an aggregate after a manifest change, send `repository_dispatch` with event type `ontology-manifest-changed` to this repo from the service repo's CI. The sender's token needs Contents: Write on this repo.

## GitLab

Pipeline: `.gitlab-ci.yml`. It runs on pipeline schedules and pipeline triggers (and manual web runs), clones the plugin at the pinned tag, aggregates, and pushes `snapshot.json` only when it changed.

Requirements:

- CI/CD variable `GITLAB_TOKEN` (masked): a group access token with scopes `read_api` and `read_repository` and role Reporter or higher, covering every listed project. The token is sent only to the GitLab API origin (`CI_API_V4_URL`, set by GitLab; default `https://gitlab.com`).
- Project setting Settings > CI/CD > Job token permissions > Permissions > "Allow Git push requests to the repository". The job pushes with `CI_JOB_TOKEN`; GitLab requires this setting to be on (GitLab 17.2+, generally available in 18.4) and the person enabling it to be a Maintainer or Owner. Pushes made with the job token do not start new pipelines.
- A pipeline schedule (for example hourly), and optionally a pipeline trigger token that service repos call after a manifest change.
- The default branch must allow pushes from the job token user. If it is protected, allow that user under Settings > Repository > Protected branches.

## Plain git hosts

Repos with `"host": "git"` are fetched by shallow clone and need no API token. The runner must be able to clone them non-interactively.
