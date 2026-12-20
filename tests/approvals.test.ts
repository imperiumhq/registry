import { describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gate, maintainers, readSummary, requiredFor, status, tally, type Review } from '../scripts/approvals'
import { body, sanitize, upsert, MARKER } from '../scripts/comment'
import { fakeApi, temp } from './helpers'

const HEAD = '1'.repeat(40)
const OLD = '2'.repeat(40)
const rv = (login: string, state: string, commit = HEAD, assoc = 'MEMBER'): Review => ({ user: { login }, state, commit_id: commit, author_association: assoc })

describe('tally', () => {
  const team = new Set(['alice', 'bob', 'carol'])
  test('counts the latest maintainer approval on the head commit only', () => {
    const t = tally([rv('alice', 'APPROVED'), rv('bob', 'APPROVED', OLD), rv('mallory', 'APPROVED'), rv('carol', 'COMMENTED')], { headSha: HEAD, author: 'dave', maintainers: team })
    expect(t.approvals).toEqual(['alice'])
  })
  test('a later dismissal or change request wins', () => {
    const t = tally([rv('alice', 'APPROVED'), rv('alice', 'DISMISSED'), rv('bob', 'APPROVED'), rv('bob', 'CHANGES_REQUESTED')], { headSha: HEAD, author: 'dave', maintainers: team })
    expect(t.approvals).toEqual([])
    expect(t.blockedBy).toEqual(['bob'])
  })
  test('a comment after an approval keeps it', () => {
    expect(tally([rv('alice', 'APPROVED'), rv('alice', 'COMMENTED')], { headSha: HEAD, author: 'dave', maintainers: team }).approvals).toEqual(['alice'])
  })
  test('the author cannot approve their own pull request', () => {
    expect(tally([rv('alice', 'APPROVED')], { headSha: HEAD, author: 'alice', maintainers: team }).approvals).toEqual([])
  })
  test('without the team, org members count', () => {
    const t = tally([rv('alice', 'APPROVED'), rv('eve', 'APPROVED', HEAD, 'CONTRIBUTOR'), rv('owner', 'APPROVED', HEAD, 'OWNER')], { headSha: HEAD, author: 'dave', maintainers: null })
    expect(t.approvals).toEqual(['alice', 'owner'])
  })
})

describe('requiredFor', () => {
  const add = (f: string) => ({ filename: f, status: 'added' })
  test('new plugins need two', () => expect(requiredFor([add('plugins/acme.a/1.0.0.json')], { newPlugin: true, summaryNeeds: 1, summaryFor: 'acme.a@1.0.0' }).needs).toBe(2))
  test('a quiet update needs one', () => expect(requiredFor([add('plugins/acme.a/1.1.0.json')], { newPlugin: false, summaryNeeds: 1, summaryFor: 'acme.a@1.1.0' }).needs).toBe(1))
  test('an update that adds permissions needs two', () => expect(requiredFor([add('plugins/acme.a/1.1.0.json')], { newPlugin: false, summaryNeeds: 2, summaryFor: 'acme.a@1.1.0' }).needs).toBe(2))
  test('a summary for another version is ignored', () => expect(requiredFor([add('plugins/acme.a/1.1.0.json')], { newPlugin: false, summaryNeeds: 1, summaryFor: 'acme.a@9.9.9' }).needs).toBe(2))
  test('no summary yet needs two', () => expect(requiredFor([add('plugins/acme.a/1.1.0.json')], { newPlugin: false, summaryNeeds: null, summaryFor: null }).needs).toBe(2))
  test('a submission mixed with other files needs two', () => expect(requiredFor([add('plugins/acme.a/1.1.0.json'), { filename: 'scripts/x.ts', status: 'modified' }], { newPlugin: false, summaryNeeds: 1, summaryFor: 'acme.a@1.1.0' }).needs).toBe(2))
  test('revocations need one, tooling needs two', () => {
    expect(requiredFor([{ filename: 'revocations/revoked.json', status: 'modified' }], { newPlugin: null, summaryNeeds: null, summaryFor: null }).needs).toBe(1)
    expect(requiredFor([{ filename: '.github/workflows/sign.yml', status: 'modified' }], { newPlugin: null, summaryNeeds: null, summaryFor: null }).needs).toBe(2)
  })
})

describe('readSummary', () => {
  test('reads a passing submission summary and distrusts anything odd', () => {
    const dir = temp()
    const f = join(dir, 's.json')
    writeFileSync(f, JSON.stringify({ kind: 'submission', needsApprovals: 1, matches: true, id: 'acme.a', version: '1.1.0' }))
    expect(readSummary(f)).toEqual({ needs: 1, for: 'acme.a@1.1.0' })
    writeFileSync(f, JSON.stringify({ kind: 'submission', needsApprovals: 1, matches: false, id: 'acme.a', version: '1.1.0' }))
    expect(readSummary(f).needs).toBe(2)
    writeFileSync(f, 'not json')
    expect(readSummary(f).needs).toBeNull()
    expect(readSummary(join(dir, 'missing.json')).needs).toBeNull()
  })
})

describe('maintainers', () => {
  test('reads the team with the team token', async () => {
    const { call, calls } = fakeApi({ 'GET /orgs/imperiumhq/teams/maintainers/members': [{ login: 'Alice' }] })
    const m = await maintainers(call, 'imperiumhq', 'team-token')
    expect([...m.members!]).toEqual(['alice'])
    expect(calls[0]!.token).toBe('team-token')
  })
  test('says clearly when the team cannot be read', async () => {
    expect((await maintainers(fakeApi({}).call, 'imperiumhq', undefined)).note).toMatch(/TEAM_READ_TOKEN is not set/)
    const { call } = fakeApi({ 'GET /orgs/imperiumhq/teams/maintainers/members': () => new Error('403') })
    const m = await maintainers(call, 'imperiumhq', 'bad')
    expect(m.members).toBeNull()
    expect(m.note).toMatch(/members:read/)
  })
})

const pr = { number: 7, html_url: 'https://github.com/imperiumhq/registry/pull/7', user: { login: 'dave' }, head: { sha: HEAD, repo: { full_name: 'dave/registry' } }, base: { ref: 'main', sha: OLD }, merged_at: '2026-12-20T00:00:00Z' }

describe('status', () => {
  test('posts a failing status until two maintainers approve a new plugin', async () => {
    const dir = temp()
    const summary = join(dir, 'summary.json')
    writeFileSync(summary, JSON.stringify({ kind: 'submission', needsApprovals: 1, matches: true, id: 'acme.a', version: '1.0.0' }))
    const routes = {
      'GET /repos/imperiumhq/registry/pulls?state=open': [{ ...pr, head: { sha: OLD, repo: { full_name: 'dave/registry' } } }, pr],
      'GET /repos/imperiumhq/registry/pulls/7/files': [{ filename: 'plugins/acme.a/1.0.0.json', status: 'added' }],
      'GET /repos/imperiumhq/registry/contents/plugins/acme.a?ref=main': 404,
      'GET /orgs/imperiumhq/teams/maintainers/members': [{ login: 'alice' }, { login: 'bob' }],
      'GET /repos/imperiumhq/registry/pulls/7/reviews': [rv('alice', 'APPROVED')],
    }
    const { call, calls } = fakeApi(routes)
    const env = { GITHUB_REPOSITORY: 'imperiumhq/registry', HEAD_SHA: HEAD, HEAD_REPO: 'dave/registry', SUMMARY_FILE: summary, TEAM_READ_TOKEN: 't' }
    const r = await status(env, call)
    expect(r).toMatchObject({ ok: false, needs: 2 })
    const post = calls.find((c) => c.method === 'POST')!
    expect(post.path).toBe(`/repos/imperiumhq/registry/statuses/${HEAD}`)
    expect(post.body).toMatchObject({ state: 'failure', context: 'registry/approvals' })
    expect((post.body as { description: string }).description).toContain('1 of 2 maintainer approvals (new plugin)')

    const two = fakeApi({ ...routes, 'GET /repos/imperiumhq/registry/pulls/7/reviews': [rv('alice', 'APPROVED'), rv('bob', 'APPROVED')] })
    expect(await status(env, two.call)).toMatchObject({ ok: true })
    expect(two.calls.find((c) => c.method === 'POST')!.body).toMatchObject({ state: 'success' })
  })

  test('ignores a pull request from another repo with the same head', async () => {
    const { call, calls } = fakeApi({ 'GET /repos/imperiumhq/registry/pulls?state=open': [{ ...pr, head: { sha: HEAD, repo: { full_name: 'eve/registry' } } }] })
    expect(await status({ GITHUB_REPOSITORY: 'imperiumhq/registry', HEAD_SHA: HEAD, HEAD_REPO: 'dave/registry' }, call)).toBeNull()
    expect(calls.some((c) => c.method === 'POST')).toBe(false)
  })
})

describe('gate', () => {
  const base = { repo: 'imperiumhq/registry', commit: OLD, file: 'plugins/acme.a/1.1.0.json', branch: 'main', teamToken: 't' }
  const routes = (reviews: Review[], files = [{ filename: 'plugins/acme.a/1.1.0.json', status: 'added' }]) => ({
    [`GET /repos/imperiumhq/registry/commits/${OLD}/pulls`]: [pr],
    'GET /repos/imperiumhq/registry/pulls/7/files': files,
    'GET /orgs/imperiumhq/teams/maintainers/members': [{ login: 'alice' }, { login: 'bob' }],
    'GET /repos/imperiumhq/registry/pulls/7/reviews': reviews,
  })
  test('passes with enough approvals on the merged head', async () => {
    expect((await gate(fakeApi(routes([rv('alice', 'APPROVED')])).call, { ...base, needs: 1, why: 'x' })).ok).toBe(true)
    expect((await gate(fakeApi(routes([rv('alice', 'APPROVED')])).call, { ...base, needs: 2, why: 'x' })).ok).toBe(false)
  })
  test('needs two when the pull request touched other files', async () => {
    const r = await gate(fakeApi(routes([rv('alice', 'APPROVED')], [{ filename: 'plugins/acme.a/1.1.0.json', status: 'added' }, { filename: 'keys/x.pub', status: 'added' }])).call, { ...base, needs: 1, why: 'x' })
    expect(r.ok).toBe(false)
    expect(r.message).toContain('other files')
  })
  test('refuses a submission that never went through a pull request', async () => {
    const r = await gate(fakeApi({ [`GET /repos/imperiumhq/registry/commits/${OLD}/pulls`]: [] }).call, { ...base, needs: 1, why: 'x' })
    expect(r.ok).toBe(false)
    expect(r.message).toContain('never reviewed')
  })
})

describe('review comment', () => {
  test('sanitizes untrusted summary text', () => {
    const s = sanitize(`hi @everyone ${MARKER} <!-- x --> <img src=x onerror=alert(1)> <script>alert(1)</script>`)
    expect(s).not.toContain(MARKER)
    expect(s).not.toContain('<!--')
    expect(s).not.toContain('<img')
    expect(s).not.toContain('<script')
    expect(s).toContain('@\u200beveryone')
    expect(sanitize('x'.repeat(70_000)).length).toBeLessThan(61_000)
    expect(body('ok', { runUrl: 'https://x', headSha: HEAD }).startsWith(MARKER)).toBe(true)
  })

  test('updates the existing bot comment instead of adding another', async () => {
    const existing = fakeApi({ 'GET /repos/imperiumhq/registry/issues/7/comments': [{ id: 1, body: 'hi', user: { login: 'dave', type: 'User' } }, { id: 2, body: `${MARKER}\nold`, user: { login: 'github-actions[bot]', type: 'Bot' } }] })
    expect(await upsert(existing.call, 'imperiumhq/registry', 7, `${MARKER}\nnew`)).toBe('updated')
    expect(existing.calls.at(-1)).toMatchObject({ method: 'PATCH', path: '/repos/imperiumhq/registry/issues/comments/2' })
    const fresh = fakeApi({ 'GET /repos/imperiumhq/registry/issues/7/comments': [{ id: 3, body: `${MARKER} spoof`, user: { login: 'dave', type: 'User' } }] })
    expect(await upsert(fresh.call, 'imperiumhq/registry', 7, `${MARKER}\nnew`)).toBe('created')
  })
})
