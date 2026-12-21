import { compareVersions, FIRST_PARTY_SOURCE, firstPartySource, ID_MAX, ID_RE, isReservedId, parseVersion } from './cli'

export { submissionPath, SUBMISSION_FILE, tagOf } from './paths'

export type Submission = { repo: string; commit: string; path?: string; build?: string; sha256: string; changelog: string }

export type Parsed<T> = { ok: true; value: T } | { ok: false; problems: string[] }

const FIELDS = ['$schema', 'repo', 'commit', 'path', 'build', 'sha256', 'changelog']
const REPO = /^https:\/\/[A-Za-z0-9.-]+(:[0-9]+)?\/[A-Za-z0-9._~/-]+$/
const PATH = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/

export { FIRST_PARTY_SOURCE, isReservedId }

export function firstPartyRepo(id: string, repo: string | undefined) {
  return isReservedId(id) && firstPartySource(repo)
}

export function validId(id: string, repo?: string) {
  return ID_RE.test(id) && id.length <= ID_MAX && (!isReservedId(id) || firstPartySource(repo))
}

export function idProblem(id: string, repo?: string) {
  if (validId(id, repo)) return null
  if (ID_RE.test(id) && id.length <= ID_MAX && isReservedId(id)) return `${id} uses the imperium. namespace, which is kept for first-party plugins. repo must be a repo under ${FIRST_PARTY_SOURCE}, like ${FIRST_PARTY_SOURCE}plugin-steam.`
  return `${id} is not a plugin id. Use reverse-domain style like acme.player-notes, at most ${ID_MAX} characters, not starting with imperium.`
}

export function validVersion(version: string) {
  return version.length <= 64 && version === version.trim() && !version.includes('+') && parseVersion(version) !== null
}

export function versionOrder(a: string, b: string) {
  return compareVersions(parseVersion(a)!, parseVersion(b)!)
}

export function parseSubmission(text: string): Parsed<Submission> {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch (e) {
    return { ok: false, problems: [`The file is not valid JSON: ${e instanceof Error ? e.message : e}`] }
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, problems: ['The file must hold a JSON object.'] }
  const o = v as Record<string, unknown>
  const problems: string[] = []
  for (const k of Object.keys(o)) if (!FIELDS.includes(k)) problems.push(`${k} is not a submission field. Use ${FIELDS.slice(1).join(', ')}.`)
  const str = (k: string) => (typeof o[k] === 'string' ? (o[k] as string) : undefined)
  const repo = str('repo')
  if (!repo || repo.length > 300 || !REPO.test(repo) || /\/\.\.?(\/|$)/.test(repo)) problems.push('repo must be a public https git URL with no credentials, like https://github.com/acme/player-notes.')
  const commit = str('commit')
  if (!commit || !/^[0-9a-f]{40}$/.test(commit)) problems.push('commit must be the full 40 character commit SHA in lowercase, not a branch or tag.')
  const path = str('path')
  if (o.path !== undefined && (!path || path.length > 200 || !PATH.test(path) || path.split('/').some((s) => s === '.' || s === '..'))) problems.push('path must be a folder inside the repo, like packages/notes, without .. or a leading slash.')
  const build = str('build')
  if (o.build !== undefined && (!build || !build.trim() || build.length > 500 || CONTROL.test(build) || build.includes('\n'))) problems.push('build must be a single line shell command of at most 500 characters.')
  const sha = str('sha256')
  if (!sha || !/^[0-9a-f]{64}$/.test(sha)) problems.push('sha256 must be the 64 character SHA-256 of the reproducible package. Review CI prints it if you do not know it yet.')
  const changelog = str('changelog')
  if (!changelog || !changelog.trim() || changelog.length > 1000 || CONTROL.test(changelog)) problems.push('changelog is required and must be at most 1000 characters.')
  if (problems.length) return { ok: false, problems }
  return { ok: true, value: { repo: repo!, commit: commit!, ...(path ? { path } : {}), ...(build ? { build: build.trim() } : {}), sha256: sha!, changelog: changelog!.trim() } }
}

