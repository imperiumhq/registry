import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { verifyRevocations } from './lib/cli'
import { loadKeys } from './lib/keys'
import { INDEX_TAG } from './registry-index'
import type { Release } from './publish'

function gh(args: string[], allowFail = false) {
  const r = Bun.spawnSync(['gh', ...args], { stdout: 'pipe', stderr: 'pipe', env: process.env as Record<string, string> })
  if (r.exitCode !== 0 && !allowFail) throw new Error(`gh ${args.slice(0, 2).join(' ')} failed: ${r.stderr.toString().trim()}`)
  return r.exitCode === 0
}

const exists = (repo: string, tag: string) => gh(['release', 'view', tag, '--repo', repo, '--json', 'tagName'], true)

export async function latestRevokedResolves(repo: string, keys: Record<string, string>, issuedAt: string, tries = 6) {
  const url = `https://github.com/${repo}/releases/latest/download/revoked.json`
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20_000) })
      if (res.ok) {
        const list = await verifyRevocations(await res.text(), keys)
        if (list.issuedAt === issuedAt) return url
      }
    } catch {}
    await Bun.sleep(10_000)
  }
  throw new Error(`${url} does not serve the revocation list just published.`)
}

async function main() {
  const repo = process.env.GITHUB_REPOSITORY!
  const sha = process.env.GITHUB_SHA!
  const out = process.env.OUT_DIR ?? '.out/publish'
  const releases = JSON.parse(readFileSync(join(out, 'releases.json'), 'utf8')) as Release[]

  for (const r of releases) {
    if (exists(repo, r.tag)) {
      gh(['release', 'upload', r.tag, ...r.files, '--clobber', '--repo', repo])
      console.log(`updated release ${r.tag}`)
    } else {
      gh(['release', 'create', r.tag, ...r.files, '--repo', repo, '--target', sha, '--title', r.title, '--notes-file', r.notes, '--latest=false'])
      console.log(`created release ${r.tag}`)
    }
  }

  const files = [join(out, 'index.json'), join(out, 'revoked.json')]
  if (exists(repo, INDEX_TAG)) {
    gh(['release', 'upload', INDEX_TAG, ...files, '--clobber', '--repo', repo])
    gh(['release', 'edit', INDEX_TAG, '--repo', repo, '--draft=false', '--prerelease=false', '--latest'])
  } else {
    gh(['release', 'create', INDEX_TAG, ...files, '--repo', repo, '--target', sha, '--title', 'Registry index and revocation list', '--notes', 'Signed index.json and revoked.json, updated on every change. This release is always marked latest so releases/latest/download/revoked.json resolves here.', '--latest'])
  }
  console.log(`published index.json and revoked.json to the ${INDEX_TAG} release`)
  const keys = loadKeys('keys')
  const issuedAt = (await verifyRevocations(readFileSync(files[1]!, 'utf8'), keys)).issuedAt
  console.log(`checked ${await latestRevokedResolves(repo, keys, issuedAt)}`)
}

if (import.meta.main) {
  try {
    await main()
  } catch (e) {
    console.error(`error: ${e instanceof Error ? e.message : e}`)
    process.exit(1)
  }
}
