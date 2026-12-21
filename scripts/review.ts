import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildSubmission, type FetchOptions } from './build'
import { code, diffPackages, renderDiff, view, viewFile, type PackageView } from './diff'
import { parseSig, sha256, verifySig } from './lib/cli'
import { changes, tree, type Tree } from './lib/git'
import { loadKeys, type PublicKeys } from './lib/keys'
import { FIRST_PARTY_SOURCE, firstPartyRepo, parseSubmission, tagOf, type Submission } from './lib/submission'
import { validateChanges, type Validated } from './validate'

export const DEFAULT_DOWNLOAD_URL = 'https://github.com/imperiumhq/registry/releases/download'

export const SENSITIVE = ['files.write', 'console.write', 'players.manage', 'servers.power', 'servers.reinstall', 'servers.startup.admin', 'users.read', 'nodes.read', 'network', 'routes', 'routes.public', 'templates']

export type Summary = {
  kind: Validated['kind'] | 'invalid'
  needsApprovals: 1 | 2
  id?: string
  version?: string
  sha256?: string
  expected?: string
  matches?: boolean
  newPlugin?: boolean
  firstParty?: boolean
  previous?: string | null
  previousVerified?: boolean
  permissions?: string[]
  network?: string[]
  addedPermissions?: string[]
  addedDomains?: string[]
  problems?: string[]
}

export async function fetchVerified(baseUrl: string, id: string, version: string, keys: PublicKeys): Promise<PackageView | null> {
  const tag = tagOf(id, version)
  const url = `${baseUrl.replace(/\/+$/, '')}/${tag}/${tag}.imp`
  try {
    const [pkg, sig] = await Promise.all([fetch(url, { signal: AbortSignal.timeout(60_000) }), fetch(`${url}.sig`, { signal: AbortSignal.timeout(30_000) })])
    if (!pkg.ok || !sig.ok) return null
    const bytes = new Uint8Array(await pkg.arrayBuffer())
    const parsed = parseSig(await sig.text())
    if (!parsed || bytes.length > 21 * 1024 * 1024) return null
    const ok = await verifySig(parsed, { id, version, sha256: sha256(bytes).toString('hex') }, keys)
    return ok.ok ? view(bytes) : null
  } catch {
    return null
  }
}

export function compareLink(repo: string, from: string, to: string) {
  const m = /^https:\/\/(github\.com|gitlab\.com|codeberg\.org)\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?)(\.git)?\/?$/.exec(repo)
  if (!m) return null
  return m[1] === 'gitlab.com' ? `https://gitlab.com/${m[2]}/-/compare/${from}...${to}` : `https://${m[1]}/${m[2]}/compare/${from}...${to}`
}

const quote = (s: string) =>
  s
    .replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c]!)
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n')

function firstPartyHeader(s: Summary) {
  const perms = s.addedPermissions ?? []
  const domains = s.addedDomains ?? []
  const lines = [s.newPlugin ? '**New first-party plugin.** Needs 1 maintainer approval.' : '**First-party update.** Needs 1 maintainer approval.', '']
  if (!s.newPlugin && s.previous && !s.previousVerified) lines.push('> [!WARNING]', `> The verified ${code(s.previous)} package could not be checked, so every permission and domain below is treated as new. Read them all before approving.`, '')
  if (!perms.length && !domains.length) return lines
  const sensitive = perms.filter((p) => SENSITIVE.includes(p))
  lines.push('> [!CAUTION]', `> **${s.newPlugin ? 'Asks for' : 'Adds'} ${perms.length ? `${perms.length} permission${perms.length === 1 ? '' : 's'}` : 'no permissions'}${domains.length ? ` and ${domains.length} network domain${domains.length === 1 ? '' : 's'}` : ''}.** Only one approval is needed, so check each one before approving.`)
  if (perms.length) lines.push('>', `> Permissions: ${perms.map(code).join(', ')}`)
  if (sensitive.length) lines.push('>', `> **Sensitive:** ${sensitive.map(code).join(', ')}`)
  if (domains.length) lines.push('>', `> Network domains: ${domains.map(code).join(', ')}`)
  lines.push('')
  return lines
}

export function renderSubmission(s: Summary, sub: Submission, diff: string, link: string | null) {
  const lines = [`## ${code(s.id!)} ${code(s.version!)}`, '']
  if (s.firstParty) lines.push(...firstPartyHeader(s))
  else lines.push(s.newPlugin ? '**New plugin.** Needs 2 maintainer approvals.' : s.needsApprovals === 2 ? '**Adds permissions or network domains, or the previous package could not be checked.** Needs 2 maintainer approvals.' : 'Nothing new asked for. Needs 1 maintainer approval.', '')
  lines.push('| | |', '|---|---|')
  lines.push(`| Source | ${code(sub.repo)} at ${code(sub.commit)}${sub.path ? ` in ${code(sub.path)}` : ''} |`)
  if (s.firstParty) lines.push(`| First party | ${code(s.id!)} is an imperium. id and the repo is under ${code(FIRST_PARTY_SOURCE)}. The signature will carry the repo as its source. |`)
  lines.push(`| Build | ${sub.build ? code(sub.build) : 'none'} |`)
  lines.push(`| Package SHA-256 | ${code(s.sha256!)} |`)
  lines.push(`| Submission sha256 | ${code(s.expected!)} ${s.matches ? '(matches)' : '(**does not match**)'} |`)
  lines.push(`| Permissions | ${s.permissions!.length ? s.permissions!.map(code).join(', ') : 'none'} |`)
  lines.push(`| Network domains | ${s.network!.length ? s.network!.map(code).join(', ') : 'none'} |`)
  lines.push('')
  if (!s.matches) lines.push(`The package built here does not match the submission. If the build is reproducible and this is the code you meant, set ${code('sha256')} to ${code(s.sha256!)}.`, '')
  lines.push('### Changelog', '', quote(sub.changelog), '')
  lines.push('### Compared with the last verified version', '')
  if (link) lines.push(`Source diff: ${link}`, '')
  if (s.previous && !s.previousVerified) lines.push(`The verified ${code(s.previous)} package could not be downloaded and checked, so this is treated as all new.`, '')
  lines.push(diff)
  return lines.join('\n')
}

export async function review(opts: { base: string; head: string; out: string; keysDir: string; downloadUrl: string; cwd?: string } & FetchOptions) {
  mkdirSync(opts.out, { recursive: true })
  const baseTree: Tree = tree(opts.base, opts.cwd)
  const r = validateChanges(changes(opts.base, opts.head, opts.cwd), baseTree, tree(opts.head, opts.cwd))
  let summary: Summary
  let markdown: string
  if (!r.ok) {
    summary = { kind: 'invalid', needsApprovals: 2, problems: r.problems }
    markdown = ['## Validation failed', '', ...r.problems.map((p) => `- ${p.replace(/[<>]/g, '')}`)].join('\n')
  } else if (r.result.kind !== 'submission') {
    const v = r.result
    summary = { kind: v.kind, needsApprovals: v.kind === 'tooling' ? 2 : 1 }
    markdown = v.kind === 'tooling' ? ['## Registry tooling change', '', 'Changes to scripts, workflows, keys or docs need 2 maintainer approvals.', '', ...v.files.map((f) => `- ${code(f)}`)].join('\n') : v.kind === 'revocations' ? '## Revocation list change\n\nThe signed revoked.json is rebuilt and published when this merges. Needs 1 maintainer approval.' : '## No changes'
  } else {
    const v = r.result
    const built = await buildSubmission(v.submission, { id: v.id, version: v.version }, opts.out, { allowFile: opts.allowFile, mapRepo: opts.mapRepo })
    const keys = loadKeys(opts.keysDir)
    const prev = v.previous ? await fetchVerified(opts.downloadUrl, v.id, v.previous, keys) : null
    const diff = diffPackages(prev, viewFile(built.file))
    const previousVerified = !!prev
    const firstParty = firstPartyRepo(v.id, v.submission.repo)
    const needs: 1 | 2 = firstParty ? 1 : v.newPlugin || !previousVerified || diff.addedPermissions.length || diff.addedDomains.length ? 2 : 1
    summary = {
      kind: 'submission',
      needsApprovals: needs,
      id: v.id,
      version: v.version,
      sha256: built.sha256,
      expected: v.submission.sha256,
      matches: built.matches,
      newPlugin: v.newPlugin,
      firstParty,
      previous: v.previous,
      previousVerified,
      permissions: diff.permissions,
      network: diff.network,
      addedPermissions: v.newPlugin ? diff.permissions : diff.addedPermissions,
      addedDomains: v.newPlugin ? diff.network : diff.addedDomains,
    }
    const prevSub = v.previous ? baseTree.read(`plugins/${v.id}/${v.previous}.json`) : null
    const prevParsed = prevSub ? parseSubmission(prevSub) : null
    const link = prevParsed?.ok && prevParsed.value.repo === v.submission.repo ? compareLink(v.submission.repo, prevParsed.value.commit, v.submission.commit) : null
    markdown = renderSubmission(summary, v.submission, renderDiff(diff), link)
    if (!built.matches) summary.problems = [`The package SHA-256 is ${built.sha256}, but the submission says ${v.submission.sha256}.`]
  }
  writeFileSync(join(opts.out, 'summary.md'), `${markdown}\n`)
  writeFileSync(join(opts.out, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`)
  return { summary, markdown }
}

function arg(name: string) {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}

if (import.meta.main) {
  try {
    const { summary, markdown } = await review({
      base: arg('--base') ?? 'HEAD^1',
      head: arg('--head') ?? 'HEAD',
      out: arg('--out') ?? '.out/review',
      keysDir: 'keys',
      downloadUrl: process.env.REGISTRY_DOWNLOAD_URL || DEFAULT_DOWNLOAD_URL,
    })
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`)
    console.log(markdown)
    if (summary.problems?.length) process.exit(1)
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    const out = arg('--out') ?? '.out/review'
    mkdirSync(out, { recursive: true })
    writeFileSync(join(out, 'summary.md'), `## Build failed\n\n\`\`\`\n${message.slice(0, 2000).replace(/`/g, "'")}\n\`\`\`\n`)
    writeFileSync(join(out, 'summary.json'), `${JSON.stringify({ kind: 'invalid', needsApprovals: 2, problems: [message.slice(0, 2000)] }, null, 2)}\n`)
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Build failed\n\n${message}\n`)
    console.error(`error: ${message}`)
    process.exit(1)
  }
}
