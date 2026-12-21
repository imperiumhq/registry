# Submitting a plugin

One pull request adds one plugin version. Nothing else goes in it.

## Before you open the pull request

- Put the source in a public git repo reachable over https.
- Make the build reproducible: commit a lockfile, install with `--frozen-lockfile`, and do not write timestamps or random values into the bundle.
- Pack it the way the registry does, twice, and check the hashes match:

```sh
imperium-plugin pack . --reproducible -o /tmp/a.imp
imperium-plugin pack . --reproducible -o /tmp/b.imp
```

## The submission file

Add `plugins/<id>/<version>.json`. The folder name must be the `id` from `imperium.json` and the file name its `version`.

```json
{
  "$schema": "../../schema/submission.schema.json",
  "repo": "https://github.com/acme/player-notes",
  "commit": "3f9c2a1d8e7b6c5a4f3e2d1c0b9a8f7e6d5c4b3a",
  "build": "bun install --frozen-lockfile && bun run build",
  "sha256": "5f1c0e7d3b2a19f8e6c4d2b0a9f8e7d6c5b4a3f2e1d0c9b8a7f6e5d4c3b2a190",
  "changelog": "Notes can now be pinned to the top."
}
```

| Field | |
|---|---|
| `repo` | Public https git URL, no credentials. |
| `commit` | The full 40 character SHA. Not a branch or tag. |
| `path` | Optional. The folder that holds `imperium.json`, if it is not the repo root. |
| `build` | Optional. One shell command, run from the repo root, before packing. |
| `sha256` | SHA-256 of `imperium-plugin pack --reproducible`. If you are not sure, put any 64 hex characters: the review build fails and tells you the hash it got. |
| `changelog` | Short. Say plainly if this version asks for a new permission or network domain, and why. |

Rules CI enforces:

- the id and version in the path match `imperium.json` in the built package
- ids starting with `imperium.` are kept for first-party plugins; the `repo` must be under `https://github.com/imperiumhq/`, and the signature then carries that repo as its `source`
- the version is higher than every version already here (no downgrades, no `+build` metadata)
- merged submission files never change and are never removed; to fix a mistake, submit a new version, or revoke one
- the pull request touches only that one file

If review finds a problem, push a fix to your repo and update `commit` and `sha256` in the same pull request.

## What happens next

1. **Review build.** CI checks out your commit in a job with a read-only token and no secrets, runs `build`, packs with `--reproducible`, and validates the manifest. It posts one comment with the permissions, network domains, package hash, and a diff against your last verified version (permission and domain changes, file list, and a source compare link).
2. **Maintainer review.** Maintainers read the source at that commit and the permissions.
   - A **new plugin**, a **new permission**, or a **new network domain** needs **2 maintainer approvals**.
   - A version that asks for nothing new needs **1**.
   - A **first-party** submission (an `imperium.` id from a repo under `https://github.com/imperiumhq/`) needs **1**, new or not. When it asks for new permissions or domains, the review comment lists them in a warning box, with sensitive ones marked, so the one approval is given knowingly.
   - Approvals only count if they are on the latest commit of the pull request. The `registry/approvals` check shows the count.
3. **Signing.** After merge, a separate workflow rebuilds your commit in a job with no secrets, then a job in the protected `signing` environment checks the hash equals the `sha256` in your file, checks the approvals again, signs it, and publishes the `<id>-<version>` release.

## First-party plugins

Repos under `imperiumhq` do not open their own pull requests. GitHub never lets the author of a pull request approve it, so a pull request opened with a maintainer's token could never get that maintainer's approval. Instead:

1. The plugin's release workflow (from [plugin-template](https://github.com/imperiumhq/plugin-template)) runs on a `v<version>` tag and sends a `repository_dispatch` of type `first-party-submission` to `imperiumhq/registry` with exactly `id`, `version`, `repo`, `commit`, `sha256` and `changelog`.
2. The `First-party submission` workflow here refuses the payload unless the id starts with `imperium.`, `repo` is exactly `https://github.com/imperiumhq/<name>` (public, not a fork), `commit` is a 40 character SHA that the repo's `v<version>` tag points at, `version` is semver and higher than every version here, `sha256` is 64 hex characters, and `changelog` is at most 1000 characters. The build command is always `bun install --frozen-lockfile && bun run build`.
3. It writes `plugins/<id>/<version>.json` on the branch `first-party/<id>-<version>` and opens the pull request as `github-actions[bot]`. Sending the same version again resets that branch and updates the same pull request.
4. Pull requests opened by `GITHUB_TOKEN` start no other workflows, so the same run builds the submission with the review workflow, then posts the `Build and review` check, the review comment and the `registry/approvals` status on the pull request.
5. A maintainer reviews and approves. The approval starts `Review event`, which recounts `registry/approvals`. One approval is enough, and signing after merge works as for any other submission.

The token for step 1 is a fine-grained personal access token:

- Resource owner: `imperiumhq`
- Repository access: only `imperiumhq/registry`
- Permissions: **Contents: Read and write** (GitHub requires this for `repository_dispatch`; Metadata: Read-only is added automatically). Nothing else.
- Saved as the secret `REGISTRY_DISPATCH_TOKEN` in each first-party plugin repo, or as an organization secret limited to those repos. Give it an expiry and renew it.

Contents write on the registry also lets the token push branches and edit releases, so keep it out of anything but first-party release jobs. It cannot merge into `main` past branch protection, and it cannot sign anything.

Third-party plugins keep the normal path: a pull request from a fork or a contributor, as described above.

## What reviewers check

- The code at `commit` does what the changelog and description say, and nothing else.
- Every permission is needed. `files.write`, `console.write`, `players.manage`, `servers.power`, `users.read` and `nodes.read` get a closer look.
- Every network domain is needed and belongs to a service the plugin plainly talks to. No telemetry the admin is not told about.
- No obfuscated or minified code that is not built from source in the repo. No downloading and running code at runtime.
- No secrets, tokens or panel data sent anywhere the admin did not configure.
- The build command only builds. It does not fetch scripts from the internet beyond the package manager and lockfile.
- The review comment hash matches what you get locally if you rebuild, for anything unusual.
- The source diff since the last verified version, not just the new files.

## Revocation

A verified version that turns out to be harmful is revoked, not deleted.

- Open a pull request that adds an entry to [`revocations/revoked.json`](revocations/revoked.json). Each entry has a `reason` that every admin sees, and exactly one of:
  - `sha256`: one exact package
  - `id`, with an optional `versions` semver range such as `<1.2.1`
  - `keyId`: everything signed by a retired key
- A revocation needs 1 maintainer approval, so it can go out fast.
- On merge, the signing workflow publishes a new signed `revoked.json` to `releases/latest/download/revoked.json`. Panels check it once a day, turn the plugin off at once, tell every admin why, and refuse to install or enable that version again.

Security problems in a verified plugin should be reported privately to the maintainers first, so the revocation lands before the problem is public.

## Registry tooling

Pull requests that change scripts, workflows, keys, docs or `CLI_COMMIT` need 2 maintainer approvals. To move to a newer CLI, change the SHA in `CLI_COMMIT`, which every workflow reads.

## For maintainers: repo settings this relies on

- Branch protection on `main`: pull requests only, squash merge only, require a code owner review, dismiss stale approvals on new commits, and require the `Build and review` check and the `registry/approvals` status.
- Environment `signing`: deployments from `main` only, approved by `@imperiumhq/maintainers`, holding `REGISTRY_SIGNING_KEY` and `REGISTRY_KEY_ID`.
- Repo secret `TEAM_READ_TOKEN`: a fine-grained token with organization Members read access, so the approval count can check who is in `@imperiumhq/maintainers`. Without it the count falls back to organization members and says so in the status.
- Settings > Actions > General > Workflow permissions: **Allow GitHub Actions to create and approve pull requests** must be on, so `First-party submission` can open pull requests. If it is greyed out, turn it on for the organization first. Approvals from `github-actions[bot]` are not counted by `registry/approvals`, and the code owner review still has to come from `@imperiumhq/maintainers`.
- The required `Build and review` check must accept the GitHub Actions app (or any source), because for first-party pull requests it is posted through the Checks API by `First-party submission`.
- Do not turn on immutable releases: the `registry` release is updated in place on every change.
