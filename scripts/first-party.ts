import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { sanitize } from './comment'
import { tree, type Tree } from './lib/git'
import { api, repoParts, type Api } from './lib/github'
import { isReservedId, parseSubmission, validId, validVersion, type Submission } from './lib/submission'
import { validateSubmissionFile } from './validate'

export const EVENT = 'first-party-submission'
export const BUILD = 'bun install --frozen-lockfile && bun run build'
export const CHECK = 'Build and review'

const KEYS = ['id', 'version', 'repo', 'commit', 'sha256', 'changelog'] as const
const REPO = /^https:\/\/github\.com\/imperiumhq\/([A-Za-z0-9_-][A-Za-z0-9._-]{0,99})$/

export type Dispatch = { id: string; version: string; name: string; file: string; submission: Submission }

export function parseDispatch(payload: unknown): { ok: true; value: Dispatch } | { ok: false; problems: string[] } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { ok: false, problems: ['client_payload must be an object.'] }
  const o = payload as Record<string, unknown>
  const problems: string[] = []
  for (const k of Object.keys(o)) if (!(KEYS as readonly string[]).includes(k)) problems.push(`${k} is not a payload field. Send ${KEYS.join(', ')}.`)
  for (const k of KEYS) if (typeof o[k] !== 'string') problems.push(`${k} is required and must be a string.`)
  if (problems.length) return { ok: false, problems }
  const s = o as Record<(typeof KEYS)[number], string>
  const m = REPO.exec(s.repo)
  if (!m || m[1]!.endsWith('.git') || m[1] === 'registry') problems.push('repo must be https://github.com/imperiumhq/<name>, with no .git, trailing slash or other path.')
  if (!isReservedId(s.id) || !s.id.startsWith('imperium.') || !validId(s.id, s.repo)) problems.push('id must be a first-party id like imperium.steam.')
  if (!validVersion(s.version)) problems.push('version must be semver like 1.2.0, without +build metadata.')
  if (!/^[0-9a-f]{40}$/.test(s.commit)) problems.push('commit must be the full 40 character commit SHA in lowercase.')
  if (!/^[0-9a-f]{64}$/.test(s.sha256)) problems.push('sha256 must be 64 lowercase hex characters.')
  if (s.changelog.length > 1000) problems.push('changelog must be at most 1000 characters.')
  if (problems.length) return { ok: false, problems }
  const parsed = parseSubmission(JSON.stringify({ repo: s.repo, commit: s.commit, build: BUILD, sha256: s.sha256, changelog: s.changelog }))
  if (!parsed.ok) return parsed
  return { ok: true, value: { id: s.id, version: s.version, name: m![1]!, file: `plugins/${s.id}/${s.version}.json`, submission: parsed.value } }
}

export function submissionText(d: Dispatch) {
  return `${JSON.stringify({ $schema: '../../schema/submission.schema.json', ...d.submission }, null, 2)}\n`
}

export async function verifySource(call: Api, d: Dispatch) {
  const repo = await call<{ full_name: string; private: boolean; fork: boolean }>(`/repos/imperiumhq/${d.name}`, { allow404: true })
  if (!repo || repo.full_name.toLowerCase() !== `imperiumhq/${d.name}`.toLowerCase()) throw new Error(`imperiumhq/${d.name} does not exist.`)
  if (repo.private || repo.fork) throw new Error(`imperiumhq/${d.name} must be a public repo that is not a fork.`)
  const tag = `v${d.version}`
  const ref = await call<{ object: { type: string; sha: string } }>(`/repos/imperiumhq/${d.name}/git/ref/tags/${encodeURIComponent(tag)}`, { allow404: true })
  if (!ref) throw new Error(`imperiumhq/${d.name} has no tag ${tag}.`)
  let target = ref.object
  if (target.type === 'tag') {
    const annotated = await call<{ object: { type: string; sha: string } }>(`/repos/imperiumhq/${d.name}/git/tags/${target.sha}`)
    if (!annotated) throw new Error(`The ${tag} tag in imperiumhq/${d.name} could not be read.`)
    target = annotated.object
  }
  if (target.type !== 'commit' || target.sha !== d.submission.commit) throw new Error(`The ${tag} tag in imperiumhq/${d.name} points at ${target.sha}, not ${d.submission.commit}.`)
}

export async function openPull(call: Api, o: { repo: string; base: string; baseSha: string; baseTree: Tree; dispatch: Dispatch; runUrl: string }) {
  const d = o.dispatch
  const text = submissionText(d)
  const valid = validateSubmissionFile(d.file, text, o.baseTree)
  if (!valid.ok) throw new Error(valid.problems.join('\n'))
  await verifySource(call, d)
  const branch = `first-party/${d.id}-${d.version}`
  const existing = await call(`/repos/${o.repo}/git/ref/heads/${branch}`, { allow404: true })
  if (existing) await call(`/repos/${o.repo}/git/refs/heads/${branch}`, { method: 'PATCH', body: { sha: o.baseSha, force: true } })
  else await call(`/repos/${o.repo}/git/refs`, { method: 'POST', body: { ref: `refs/heads/${branch}`, sha: o.baseSha } })
  const put = await call<{ commit: { sha: string } }>(`/repos/${o.repo}/contents/${d.file}`, { method: 'PUT', body: { message: `Add ${d.id} ${d.version}`, content: Buffer.from(text).toString('base64'), branch } })
  const head = put?.commit.sha ?? ''
  if (!/^[0-9a-f]{40}$/.test(head)) throw new Error('GitHub did not return the new commit.')
  const owner = repoParts(o.repo).owner
  const open = (await call<{ number: number }[]>(`/repos/${o.repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}&base=${encodeURIComponent(o.base)}`)) ?? []
  const release = `${d.submission.repo}/releases/tag/v${d.version}`
  const body = [`First-party release ${release}`, '', `Opened by the first-party submission workflow: ${o.runUrl}`, '', 'Needs 1 maintainer approval. The review build and comment are posted by that run.'].join('\n')
  const pr = open[0] ?? (await call<{ number: number }>(`/repos/${o.repo}/pulls`, { method: 'POST', body: { title: `Add ${d.id} ${d.version}`, head: branch, base: o.base, body, maintainer_can_modify: false } }))
  if (!pr?.number) throw new Error('The pull request could not be opened.')
  return { pr: pr.number, head, branch, reused: !!open[0] }
}

export async function reportCheck(call: Api, o: { repo: string; headSha: string; result: string; runUrl: string; summary: string }) {
  const ok = o.result === 'success'
  const text = sanitize(o.summary).slice(0, 60_000)
  await call(`/repos/${o.repo}/check-runs`, {
    method: 'POST',
    body: { name: CHECK, head_sha: o.headSha, status: 'completed', conclusion: ok ? 'success' : 'failure', details_url: o.runUrl, output: { title: ok ? 'Review build passed' : `Review build ${o.result || 'did not run'}`, summary: text || 'The review run did not leave a summary. Open the build log.' } },
  })
  return ok
}

function output(values: Record<string, string | number>) {
  const lines = Object.entries(values).map(([k, v]) => `${k}=${v}`)
  console.log(lines.join('\n'))
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`)
}

async function main() {
  const env = process.env as Record<string, string | undefined>
  const repo = env.GITHUB_REPOSITORY!
  const call = api(env.GITHUB_TOKEN)
  const runUrl = `${env.GITHUB_SERVER_URL}/${repo}/actions/runs/${env.GITHUB_RUN_ID}`
  const cmd = process.argv[2]
  if (cmd === 'open') {
    const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, 'utf8').slice(0, 100_000)) as { action?: string; client_payload?: unknown }
    if (event.action !== EVENT) throw new Error(`This only handles ${EVENT} dispatches.`)
    const p = parseDispatch(event.client_payload)
    if (!p.ok) throw new Error(`The dispatch payload was refused:\n${p.problems.map((m) => `- ${m}`).join('\n')}`)
    const baseSha = env.BASE_SHA ?? ''
    if (!/^[0-9a-f]{40}$/.test(baseSha)) throw new Error('BASE_SHA is not a commit SHA.')
    const r = await openPull(call, { repo, base: env.BASE_BRANCH ?? 'main', baseSha, baseTree: tree(baseSha), dispatch: p.value, runUrl })
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${r.reused ? 'Updated' : 'Opened'} #${r.pr} for \`${p.value.id}\` \`${p.value.version}\` at \`${r.head}\`.\n`)
    output({ pr: r.pr, head: r.head })
  } else if (cmd === 'check') {
    const headSha = env.HEAD_SHA ?? ''
    if (!/^[0-9a-f]{40}$/.test(headSha)) throw new Error('HEAD_SHA is not a commit SHA.')
    const file = env.SUMMARY_FILE ?? ''
    const summary = existsSync(file) ? readFileSync(file, 'utf8').slice(0, 120_000) : ''
    const ok = await reportCheck(call, { repo, headSha, result: env.REVIEW_RESULT ?? '', runUrl, summary })
    console.log(`${CHECK}: ${ok ? 'success' : 'failure'} on ${headSha}`)
  } else {
    console.error('usage: bun scripts/first-party.ts open|check')
    process.exit(2)
  }
}

if (import.meta.main) {
  try {
    await main()
  } catch (e) {
    console.error(`error: ${e instanceof Error ? e.message : e}`)
    process.exit(1)
  }
}
