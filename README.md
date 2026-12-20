# Imperium plugin registry

This repo is the list of **verified** Imperium plugins and themes. It holds no code and no binaries. Each verified version is one small file, `plugins/<id>/<version>.json`, that points at a public git repo and an exact commit.

When a submission is merged, CI rebuilds that commit, checks the package is byte for byte the one maintainers reviewed, signs it with the registry key, and publishes it here as a release. Imperium panels download plugins from those releases and check the signature before installing.

Full guide for plugin authors and admins: [Verified plugins](https://github.com/imperiumhq/plugins/blob/main/docs/signing.md).

## What verified means

A plugin shown as **Verified by Imperium** means:

- a maintainer read the source at that commit, plus the permissions and network domains it asks for
- the registry built that commit itself, in a job with no secrets, and got a package with a known SHA-256
- the registry signed that hash, and the package on the panel has that same hash

It does not mean the plugin is bug free or supported by Imperium. It means someone outside the author looked at it, and the bytes were not swapped afterwards.

## What gets published

Every verified version is a release named `<id>-<version>` with two assets:

```
https://github.com/imperiumhq/registry/releases/download/<id>-<version>/<id>-<version>.imp
https://github.com/imperiumhq/registry/releases/download/<id>-<version>/<id>-<version>.imp.sig
```

The `registry` release holds the files panels poll. It is always the release marked latest, so these URLs resolve:

```
https://github.com/imperiumhq/registry/releases/latest/download/revoked.json
https://github.com/imperiumhq/registry/releases/latest/download/index.json
```

- `revoked.json` is the signed revocation list in the SDK format: `{ keyId, payload, sig }`, where `sig` signs `imperium-revoked-v1`, a newline, then `payload`. The source list is [`revocations/revoked.json`](revocations/revoked.json).
- `index.json` lists every verified version with its `sha256`, `permissions`, `network`, `keyId`, `signedAt`, source `repo` and `commit`, and download `url`. Revoked versions carry a `revoked` reason. It uses the same envelope, with `sig` over `imperium-index-v1`, a newline, then `payload`.

## Keys

| keyId | Public key (SPKI, base64) |
|---|---|
| `imp-2026-1` | `MCowBQYDK2VwAyEAWKaRGnLKyziN2W3Gx7nmWgyd3jj3mkOOZ7taeX8PZwE=` |

The same keys are in [`keys/`](keys) and built into the panel. The private key only exists as a secret in this repo's protected `signing` environment. Check a package yourself with:

```sh
imperium-plugin verify acme.player-notes-1.2.0.imp MCowBQYDK2VwAyEAWKaRGnLKyziN2W3Gx7nmWgyd3jj3mkOOZ7taeX8PZwE=
```

## Submitting

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Security

Found a problem in a verified plugin? Report it privately to the Imperium maintainers, not in a public issue, so it can be revoked before it is widely known.

## Repo layout

```
plugins/<id>/<version>.json   one file per verified version, never edited after merge
schema/                       JSON schema for those files
revocations/revoked.json      revocation source list (signed on publish)
keys/<keyId>.pub              registry public keys
scripts/                      validate, build, diff, sign, index (Bun, uses the imperium-plugin CLI)
CLI_COMMIT                    the imperiumhq/plugins commit every workflow uses for the CLI
.github/workflows/            review, comment, approvals and signing
```

## Licence

The registry metadata and tooling are MIT, see [LICENSE](LICENSE). Each plugin keeps its own licence, set by its author.
