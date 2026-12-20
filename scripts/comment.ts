import { existsSync, readFileSync } from 'node:fs'
import { findOpenPull } from './approvals'
import { all, api, type Api } from './lib/github'

export const MARKER = '<!-- imperium-registry-review -->'
const MAX = 60_000

export function sanitize(text: string) {
  let t = text.replace(/\r/g, '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
  t = t.replaceAll(MARKER, '').replace(/<!--|-->/g, '')
  t = t.replace(/@(?=[A-Za-z0-9-])/g, '@\u200b')
  t = t.replace(/<\s*\/?\s*(script|iframe|img|picture|source|video|audio|object|embed|form|input|style|link|meta|base)\b[^>]*>/gi, '')
  if (t.length > MAX) t = `${t.slice(0, MAX)}\n\n(cut, see the job summary for the rest)`
  return t
}

export function body(summary: string, meta: { runUrl: string; headSha: string }) {
  return [MARKER, `**Registry review** for \`${meta.headSha.slice(0, 12)}\` ([build log](${meta.runUrl}))`, '', 'Written by this pull request\'s own review run. What gets signed is decided on main: the submission is rebuilt there and must match its `sha256`.', '', sanitize(summary)].join('\n')
}

export async function upsert(call: Api, repo: string, pr: number, text: string) {
  const comments = await all<{ id: number; body?: string; user: { login: string; type: string } | null }>(call, `/repos/${repo}/issues/${pr}/comments`)
  const mine = comments.find((c) => c.user?.login === 'github-actions[bot]' && c.body?.startsWith(MARKER))
  if (mine) await call(`/repos/${repo}/issues/comments/${mine.id}`, { method: 'PATCH', body: { body: text } })
  else await call(`/repos/${repo}/issues/${pr}/comments`, { method: 'POST', body: { body: text } })
  return mine ? 'updated' : 'created'
}

if (import.meta.main) {
  const env = process.env as Record<string, string | undefined>
  const repo = env.GITHUB_REPOSITORY!
  const headSha = env.HEAD_SHA ?? ''
  if (!/^[0-9a-f]{40}$/.test(headSha)) throw new Error('HEAD_SHA is not a commit SHA.')
  const call = api(env.GITHUB_TOKEN)
  const pr = await findOpenPull(call, repo, headSha, env.HEAD_REPO ?? '')
  if (!pr) {
    console.log(`No open pull request has head ${headSha}.`)
    process.exit(0)
  }
  const file = env.SUMMARY_FILE ?? ''
  const summary = existsSync(file) ? readFileSync(file, 'utf8').slice(0, MAX * 2) : 'The review run did not leave a summary. Open the build log.'
  const done = await upsert(call, repo, pr.number, body(summary, { runUrl: env.RUN_URL ?? '', headSha }))
  console.log(`${done} the review comment on #${pr.number}`)
}
