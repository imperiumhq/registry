import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gate } from './approvals'
import { domainsOf, permissionsOf } from './diff'
import { manifestOf, revokedReason, sha256 } from './lib/cli'
import { git, tree, type Tree } from './lib/git'
import { api, type Api } from './lib/github'
import { loadKeys, signingKey, type PublicKeys } from './lib/keys'
import { parseRevocationSource } from './lib/revocations'
import { firstPartyRepo, tagOf } from './lib/submission'
import { pending, type Pending } from './pending'
import { entryFor, fetchIndex, mergeIndex, previousEntry, sealIndex, type IndexEntry } from './registry-index'
import { buildRevoked } from './revoked'
import { DEFAULT_DOWNLOAD_URL } from './review'
import { signImp } from './sign'
import { REVOCATIONS_FILE } from './validate'

export type Release = { tag: string; title: string; notes: string; files: string[] }

export function needsFor(index: IndexEntry[], p: Pending, m: ReturnType<typeof manifestOf>): { needs: 1 | 2; why: string } {
  if (firstPartyRepo(p.id, p.submission.repo)) return { needs: 1, why: 'first-party plugin' }
  const prev = previousEntry(index, p.id, p.version)
  if (!prev) return { needs: 2, why: 'new plugin, or no earlier signed version' }
  const perms = permissionsOf(m).filter((x) => !prev.permissions.includes(x))
  const domains = domainsOf(m).filter((x) => !prev.network.includes(x))
  if (perms.length || domains.length) return { needs: 2, why: `adds ${[...perms, ...domains].join(', ')} since ${prev.version}` }
  return { needs: 1, why: `nothing new since ${prev.version}` }
}

export function notesFor(p: Pending, hash: string) {
  return [p.submission.changelog, '', `Source: ${p.submission.repo} at ${p.submission.commit}${p.submission.path ? ` in ${p.submission.path}` : ''}`, `SHA-256: ${hash}`, `Submission: ${p.file}`].join('\n')
}

export function addedIn(file: string, cwd?: string) {
  const sha = git(['log', '--diff-filter=A', '--format=%H', '-1', '--', file], { cwd }).out.trim()
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`Could not find the commit that added ${file}. Is the checkout shallow?`)
  return sha
}

export type PublishOptions = {
  head: Tree
  cwd?: string
  packages: string
  out: string
  downloadUrl: string
  repo: string
  branch: string
  keys: PublicKeys
  key: CryptoKey
  keyId: string
  index: IndexEntry[]
  call: Api
  teamToken: string | undefined
}

export async function publish(o: PublishOptions) {
  const { packages, out, downloadUrl, repo, branch, keys, key, keyId, index, call } = o
  mkdirSync(out, { recursive: true })
  const revSource = o.head.read(REVOCATIONS_FILE)
  if (revSource === null) throw new Error(`${REVOCATIONS_FILE} is missing.`)
  const rev = parseRevocationSource(revSource)
  if (!rev.ok) throw new Error(rev.problems.join('\n'))
  const list = pending(o.head, index)

  const ready: { p: Pending; file: string; hash: string; manifest: ReturnType<typeof manifestOf> }[] = []
  const problems: string[] = []
  for (const p of list) {
    const tag = tagOf(p.id, p.version)
    const file = join(packages, `${tag}.imp`)
    if (!existsSync(file)) {
      problems.push(`${tag}: the build job did not produce ${tag}.imp.`)
      continue
    }
    const bytes = new Uint8Array(readFileSync(file))
    const hash = sha256(bytes).toString('hex')
    if (hash !== p.submission.sha256) {
      problems.push(`${tag}: rebuilt SHA-256 ${hash} does not match the reviewed ${p.submission.sha256}.`)
      continue
    }
    const manifest = manifestOf(bytes, { firstParty: firstPartyRepo(p.id, p.submission.repo) })
    const revoked = revokedReason(rev.value, { id: p.id, version: p.version, sha256: hash, keyId })
    if (revoked) {
      console.log(`${tag}: skipped, it is on the revocation list (${revoked}).`)
      continue
    }
    const need = needsFor(index, p, manifest)
    const g = await gate(call, { repo, commit: addedIn(p.file, o.cwd), file: p.file, needs: need.needs, why: need.why, branch, teamToken: o.teamToken })
    console.log(g.message)
    if (!g.ok) {
      problems.push(`${tag}: not enough maintainer approvals. ${g.message}`)
      continue
    }
    ready.push({ p, file, hash, manifest })
  }
  if (problems.length) throw new Error(`Nothing was signed:\n${problems.map((m) => `- ${m}`).join('\n')}`)

  const releases: Release[] = []
  const added: IndexEntry[] = []
  for (const r of ready) {
    const tag = tagOf(r.p.id, r.p.version)
    const dest = join(out, `${tag}.imp`)
    copyFileSync(r.file, dest)
    const sig = await signImp(dest, { id: r.p.id, version: r.p.version, sha256: r.p.submission.sha256, repo: r.p.submission.repo }, key, keyId, keys)
    const notes = join(out, `${tag}.notes.md`)
    writeFileSync(notes, `${notesFor(r.p, r.hash)}\n`)
    releases.push({ tag, title: `${r.manifest.name} ${r.p.version} (${r.p.id})`, notes, files: [dest, `${dest}.sig`] })
    added.push(entryFor(sig, r.manifest, r.p.submission, downloadUrl))
    console.log(`signed ${tag}`)
  }

  const entries = mergeIndex(index, added, rev.value)
  writeFileSync(join(out, 'index.json'), `${JSON.stringify(await sealIndex(entries, key, keyId), null, 2)}\n`)
  writeFileSync(join(out, 'revoked.json'), `${JSON.stringify(await buildRevoked(revSource, key, keyId, keys), null, 2)}\n`)
  writeFileSync(join(out, 'releases.json'), `${JSON.stringify(releases, null, 2)}\n`)
  console.log(`index.json lists ${entries.length} versions; revoked.json has ${rev.value.length} entries`)
  return { releases, entries }
}

async function main() {
  const env = process.env as Record<string, string | undefined>
  const downloadUrl = env.REGISTRY_DOWNLOAD_URL || DEFAULT_DOWNLOAD_URL
  const keys = loadKeys('keys')
  const { key, keyId } = await signingKey(env, keys)
  await publish({
    head: tree('HEAD'),
    packages: env.PACKAGES_DIR ?? '.out/packages',
    out: env.OUT_DIR ?? '.out/publish',
    downloadUrl,
    repo: env.GITHUB_REPOSITORY!,
    branch: env.BRANCH ?? 'main',
    keys,
    key,
    keyId,
    index: await fetchIndex(downloadUrl, keys),
    call: api(env.GITHUB_TOKEN),
    teamToken: env.TEAM_READ_TOKEN,
  })
}

if (import.meta.main) {
  try {
    await main()
  } catch (e) {
    console.error(`error: ${e instanceof Error ? e.message : e}`)
    process.exit(1)
  }
}
