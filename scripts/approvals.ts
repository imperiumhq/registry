import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { all, api, ApiError, repoParts, type Api } from './lib/github'
import { REVOCATIONS_FILE, submissionPath } from './lib/paths'

export const CONTEXT = 'registry/approvals'
export const TEAM = 'maintainers'

export type Review = { user: { login: string } | null; state: string; commit_id: string; author_association: string; submitted_at?: string }
export type Pull = { number: number; html_url: string; user: { login: string }; head: { sha: string; repo: { full_name: string } | null }; base: { ref: string; sha: string }; merged_at?: string | null }
export type PullFile = { filename: string; status: string }
export type Maintainers = { members: Set<string> | null; note: string | null }

export function tally(reviews: Review[], opts: { headSha: string; author: string; maintainers: Set<string> | null }) {
  const latest = new Map<string, Review>()
  for (const r of reviews) {
    const login = r.user?.login
    if (!login || login === opts.author) continue
    if (!['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state)) continue
    latest.set(login, r)
  }
  const counts = (login: string, r: Review) => (opts.maintainers ? opts.maintainers.has(login.toLowerCase()) : r.author_association === 'OWNER' || r.author_association === 'MEMBER')
  const approvals: string[] = []
  const blockedBy: string[] = []
  for (const [login, r] of latest) {
    if (!counts(login, r)) continue
    if (r.state === 'CHANGES_REQUESTED') blockedBy.push(login)
    else if (r.state === 'APPROVED' && r.commit_id === opts.headSha) approvals.push(login)
  }
  return { approvals: approvals.sort(), blockedBy: blockedBy.sort() }
}

export async function maintainers(call: Api, org: string, teamToken: string | undefined): Promise<Maintainers> {
  if (!teamToken) return { members: null, note: 'TEAM_READ_TOKEN is not set, so team membership cannot be read. Counting approvals from organization members instead.' }
  try {
    const list = await all<{ login: string }>(call, `/orgs/${org}/teams/${TEAM}/members`, { token: teamToken })
    return { members: new Set(list.map((m) => m.login.toLowerCase())), note: null }
  } catch (e) {
    const status = e instanceof ApiError ? e.status : 0
    return { members: null, note: `The ${org}/${TEAM} team could not be read (${status || 'error'}). Check TEAM_READ_TOKEN has members:read. Counting approvals from organization members instead.` }
  }
}

export function requiredFor(files: PullFile[], opts: { newPlugin: boolean | null; summaryNeeds: number | null; summaryFor: string | null; firstParty?: boolean }): { needs: 1 | 2; why: string } {
  const plugins = files.filter((f) => f.filename.startsWith('plugins/'))
  const others = files.filter((f) => !f.filename.startsWith('plugins/'))
  if (!plugins.length) {
    if (others.length && others.every((f) => f.filename === REVOCATIONS_FILE)) return { needs: 1, why: 'revocation list change' }
    return { needs: 2, why: 'registry tooling change' }
  }
  if (others.length || plugins.length !== 1 || plugins[0]!.status !== 'added') return { needs: 2, why: 'not a single new submission file' }
  const where = submissionPath(plugins[0]!.filename)
  if (!where) return { needs: 2, why: 'not a submission path' }
  if (opts.firstParty) return { needs: 1, why: 'first-party plugin' }
  if (opts.newPlugin !== false) return { needs: 2, why: 'new plugin' }
  if (opts.summaryNeeds !== 1 || opts.summaryFor !== `${where.id}@${where.version}`) return { needs: 2, why: 'adds permissions or domains, or the review build has not passed' }
  return { needs: 1, why: 'new version, nothing new asked for' }
}

export function readSummary(file: string | undefined): { needs: number | null; for: string | null } {
  if (!file || !existsSync(file)) return { needs: null, for: null }
  try {
    const s = JSON.parse(readFileSync(file, 'utf8').slice(0, 200_000)) as Record<string, unknown>
    const needs = s.needsApprovals === 1 ? 1 : s.needsApprovals === 2 ? 2 : null
    const ok = s.kind === 'submission' && s.matches === true && typeof s.id === 'string' && typeof s.version === 'string'
    return { needs: ok ? needs : 2, for: ok ? `${s.id}@${s.version}` : null }
  } catch {
    return { needs: null, for: null }
  }
}

export async function findOpenPull(call: Api, repo: string, headSha: string, headRepo: string) {
  const pulls = await all<Pull>(call, `/repos/${repo}/pulls?state=open`)
  return pulls.find((p) => p.head.sha === headSha && p.head.repo?.full_name === headRepo) ?? null
}

export async function latestReviewRun(call: Api, repo: string, headSha: string) {
  const r = await call<{ workflow_runs: { id: number; event: string; status: string; created_at: string }[] }>(`/repos/${repo}/actions/workflows/review.yml/runs?head_sha=${headSha}&event=pull_request&status=completed&per_page=20`)
  const runs = (r?.workflow_runs ?? []).sort((a, b) => (a.created_at < b.created_at ? 1 : -1))
  return runs[0]?.id ?? null
}

export async function isFirstParty(call: Api, repo: string, headSha: string, files: PullFile[]) {
  const where = files.length === 1 && files[0]!.status === 'added' ? submissionPath(files[0]!.filename) : null
  if (!where || !where.id.startsWith('imperium.')) return false
  const file = await call<{ content?: string; encoding?: string }>(`/repos/${repo}/contents/${files[0]!.filename.split('/').map(encodeURIComponent).join('/')}?ref=${headSha}`, { allow404: true })
  if (!file?.content || file.encoding !== 'base64') return false
  const { firstPartyRepo, parseSubmission } = await import('./lib/submission')
  const parsed = parseSubmission(Buffer.from(file.content, 'base64').toString('utf8'))
  return parsed.ok && firstPartyRepo(where.id, parsed.value.repo)
}

async function isNewPlugin(call: Api, repo: string, baseRef: string, files: PullFile[]) {
  const where = files.length === 1 ? submissionPath(files[0]!.filename) : null
  if (!where) return null
  const found = await call(`/repos/${repo}/contents/plugins/${encodeURIComponent(where.id)}?ref=${encodeURIComponent(baseRef)}`, { allow404: true })
  return found === null
}

export async function status(env: Record<string, string | undefined>, call: Api = api(env.GITHUB_TOKEN)) {
  const repo = env.GITHUB_REPOSITORY!
  const headSha = env.HEAD_SHA ?? ''
  const headRepo = env.HEAD_REPO ?? ''
  if (!/^[0-9a-f]{40}$/.test(headSha)) throw new Error('HEAD_SHA is not a commit SHA.')
  const pr = await findOpenPull(call, repo, headSha, headRepo)
  if (!pr) {
    console.log(`No open pull request has head ${headSha}. Nothing to do.`)
    return null
  }
  const files = await all<PullFile>(call, `/repos/${repo}/pulls/${pr.number}/files`)
  const summary = readSummary(env.SUMMARY_FILE)
  const firstParty = await isFirstParty(call, repo, headSha, files)
  const need = requiredFor(files, { newPlugin: firstParty ? null : await isNewPlugin(call, repo, pr.base.ref, files), summaryNeeds: summary.needs, summaryFor: summary.for, firstParty })
  const team = await maintainers(call, repoParts(repo).owner, env.TEAM_READ_TOKEN)
  const reviews = await all<Review>(call, `/repos/${repo}/pulls/${pr.number}/reviews`)
  const t = tally(reviews, { headSha, author: pr.user.login, maintainers: team.members })
  const ok = !t.blockedBy.length && t.approvals.length >= need.needs
  const who = team.members ? 'maintainer' : 'org member'
  const description = (t.blockedBy.length ? `Changes requested by ${t.blockedBy.join(', ')}` : `${Math.min(t.approvals.length, need.needs)} of ${need.needs} ${who} approvals (${need.why})${team.members ? '' : ', team not readable'}`).slice(0, 140)
  await call(`/repos/${repo}/statuses/${headSha}`, { method: 'POST', body: { state: ok ? 'success' : 'failure', context: CONTEXT, description, target_url: pr.html_url } })
  const lines = [`PR #${pr.number}: ${description}`, `approved by: ${t.approvals.join(', ') || 'nobody yet'} on ${headSha}`, ...(team.note ? [team.note] : [])]
  console.log(lines.join('\n'))
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${lines.map((l) => `- ${l}`).join('\n')}\n`)
  return { ok, needs: need.needs, approvals: t.approvals }
}

export async function mergedPullFor(call: Api, repo: string, commit: string, branch: string) {
  const pulls = (await call<Pull[]>(`/repos/${repo}/commits/${commit}/pulls`)) ?? []
  return pulls.find((p) => !!p.merged_at && p.base.ref === branch) ?? null
}

export async function gate(call: Api, opts: { repo: string; commit: string; file: string; needs: 1 | 2; why: string; branch: string; teamToken: string | undefined }) {
  const pr = await mergedPullFor(call, opts.repo, opts.commit, opts.branch)
  if (!pr) return { ok: false, message: `${opts.file} did not come from a merged pull request into ${opts.branch}, so it was never reviewed.` }
  const files = await all<PullFile>(call, `/repos/${opts.repo}/pulls/${pr.number}/files`)
  const only = files.length === 1 && files[0]!.filename === opts.file
  const needs: 1 | 2 = only ? opts.needs : 2
  const why = only ? opts.why : 'the pull request also changed other files'
  const team = await maintainers(call, repoParts(opts.repo).owner, opts.teamToken)
  const reviews = await all<Review>(call, `/repos/${opts.repo}/pulls/${pr.number}/reviews`)
  const t = tally(reviews, { headSha: pr.head.sha, author: pr.user.login, maintainers: team.members })
  const ok = t.approvals.length >= needs && !t.blockedBy.length
  const message = `${opts.file} (PR #${pr.number}, ${why}): ${t.approvals.length} of ${needs} approvals${t.approvals.length ? ` by ${t.approvals.join(', ')}` : ''}${t.blockedBy.length ? `, changes requested by ${t.blockedBy.join(', ')}` : ''}${team.note ? `. ${team.note}` : ''}`
  return { ok, message }
}

if (import.meta.main) {
  const cmd = process.argv[2]
  const env = process.env as Record<string, string | undefined>
  if (cmd === 'find-run') {
    if (!/^[0-9a-f]{40}$/.test(env.HEAD_SHA ?? '')) throw new Error('HEAD_SHA is not a commit SHA.')
    const run = await latestReviewRun(api(env.GITHUB_TOKEN), env.GITHUB_REPOSITORY!, env.HEAD_SHA ?? '')
    console.log(run ? `review run ${run}` : 'no completed review run yet')
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `run=${run ?? ''}\n`)
  } else if (cmd === 'status') {
    await status(env)
  } else {
    console.error('usage: bun scripts/approvals.ts find-run|status')
    process.exit(2)
  }
}
