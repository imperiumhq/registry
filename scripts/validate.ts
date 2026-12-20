import { appendFileSync, writeFileSync } from 'node:fs'
import { REVOCATIONS_FILE } from './lib/paths'
import { changes as gitChanges, tree, type Change, type Tree } from './lib/git'
import { parseRevocationSource } from './lib/revocations'
import { parseSubmission, submissionPath, validId, validVersion, versionOrder, type Submission } from './lib/submission'

export type Validated =
  | { kind: 'submission'; file: string; id: string; version: string; submission: Submission; previous: string | null; newPlugin: boolean }
  | { kind: 'revocations' }
  | { kind: 'tooling'; files: string[] }
  | { kind: 'empty' }

export type Outcome = { ok: true; result: Validated } | { ok: false; problems: string[] }

export { REVOCATIONS_FILE }

export function versionsIn(base: Tree, id: string) {
  return base
    .list(`plugins/${id}`)
    .map((p) => submissionPath(p))
    .filter((p): p is { id: string; version: string } => !!p && p.id === id && validVersion(p.version))
    .map((p) => p.version)
    .sort(versionOrder)
}

export function validateSubmissionFile(file: string, text: string | null, base: Tree): Outcome {
  const where = submissionPath(file)
  if (!where) return { ok: false, problems: [`${file} is not at plugins/<id>/<version>.json.`] }
  const { id, version } = where
  const problems: string[] = []
  if (!validId(id)) problems.push(`${id} is not a plugin id. Use reverse-domain style like acme.player-notes, at most 48 characters, not starting with imperium.`)
  if (!validVersion(version)) problems.push(`${version} is not a version. Use semver like 1.2.0, without +build metadata.`)
  if (text === null) problems.push(`${file} could not be read.`)
  let submission: Submission | null = null
  if (text !== null) {
    const p = parseSubmission(text)
    if (p.ok) submission = p.value
    else problems.push(...p.problems.map((m) => `${file}: ${m}`))
  }
  if (problems.length) return { ok: false, problems }
  const existing = versionsIn(base, id)
  if (existing.includes(version)) return { ok: false, problems: [`${id} ${version} is already in the registry. Versions never change once merged; submit a new version.`] }
  const newer = existing.filter((v) => versionOrder(v, version) > 0)
  if (newer.length) return { ok: false, problems: [`${version} is lower than ${newer.at(-1)}, which is already in the registry. Downgrades are not accepted.`] }
  return { ok: true, result: { kind: 'submission', file, id, version, submission: submission!, previous: existing.at(-1) ?? null, newPlugin: existing.length === 0 } }
}

export function validateChanges(list: Change[], base: Tree, head: Tree): Outcome {
  if (!list.length) return { ok: true, result: { kind: 'empty' } }
  const plugins = list.filter((c) => c.path.startsWith('plugins/'))
  const revocations = list.filter((c) => c.path === REVOCATIONS_FILE)
  const other = list.filter((c) => !c.path.startsWith('plugins/') && c.path !== REVOCATIONS_FILE)
  const problems: string[] = []

  if (plugins.length) {
    for (const c of plugins) if (c.status !== 'A') problems.push(`${c.path} ${c.status === 'D' ? 'is removed' : 'is changed'}. Merged submissions never change or go away; submit a new version, or revoke one in ${REVOCATIONS_FILE}.`)
    if (plugins.length > 1) problems.push('A pull request can add only one plugin version. Split the others into their own pull requests.')
    if (other.length || revocations.length) problems.push(`A submission pull request can only add its one file. It also touches ${[...revocations, ...other].map((c) => c.path).join(', ')}.`)
    if (problems.length) return { ok: false, problems }
    const file = plugins[0]!.path
    return validateSubmissionFile(file, head.read(file), base)
  }

  if (revocations.length) {
    if (other.length) return { ok: false, problems: [`A revocation pull request can only change ${REVOCATIONS_FILE}. It also touches ${other.map((c) => c.path).join(', ')}.`] }
    const text = head.read(REVOCATIONS_FILE)
    if (text === null) return { ok: false, problems: [`${REVOCATIONS_FILE} cannot be removed.`] }
    const r = parseRevocationSource(text)
    return r.ok ? { ok: true, result: { kind: 'revocations' } } : { ok: false, problems: r.problems }
  }

  return { ok: true, result: { kind: 'tooling', files: other.map((c) => c.path) } }
}

export function validateTree(head: Tree): string[] {
  const problems: string[] = []
  for (const dir of head.list('plugins')) {
    const id = dir.slice('plugins/'.length)
    for (const file of head.list(dir)) {
      const where = submissionPath(file)
      if (!where || where.id !== id) {
        problems.push(`${file} is not at plugins/<id>/<version>.json.`)
        continue
      }
      if (!validId(where.id) || !validVersion(where.version)) problems.push(`${file} does not have a valid id and version in its path.`)
      const text = head.read(file)
      const p = text === null ? null : parseSubmission(text)
      if (!p || !p.ok) problems.push(...(p && !p.ok ? p.problems.map((m) => `${file}: ${m}`) : [`${file} could not be read.`]))
    }
  }
  const rev = head.read(REVOCATIONS_FILE)
  if (rev === null) problems.push(`${REVOCATIONS_FILE} is missing.`)
  else {
    const r = parseRevocationSource(rev)
    if (!r.ok) problems.push(...r.problems)
  }
  return problems
}

function arg(name: string) {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}

if (import.meta.main) {
  const base = arg('--base') ?? 'HEAD^1'
  const head = arg('--head') ?? 'HEAD'
  const out = arg('--out')
  const r = validateChanges(gitChanges(base, head), tree(base), tree(head))
  if (!r.ok) {
    console.error(`Validation failed:\n${r.problems.map((p) => `- ${p}`).join('\n')}`)
    if (out) writeFileSync(out, `${JSON.stringify({ ok: false, problems: r.problems }, null, 2)}\n`)
    process.exit(1)
  }
  const res = r.result
  console.log(res.kind === 'submission' ? `ok: ${res.id} ${res.version}${res.newPlugin ? ' (new plugin)' : ` (previous ${res.previous})`}` : `ok: ${res.kind}`)
  if (out) writeFileSync(out, `${JSON.stringify({ ok: true, ...res }, null, 2)}\n`)
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `kind=${res.kind}\n`)
}
