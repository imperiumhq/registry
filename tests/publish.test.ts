import { afterAll, describe, expect, test } from 'bun:test'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { verifyFile } from '../.cli/cli/imperium-plugin'
import { buildSubmission } from '../scripts/build'
import { verifyRevocations } from '../scripts/lib/cli'
import { tree } from '../scripts/lib/git'
import { loadKeys } from '../scripts/lib/keys'
import { publish } from '../scripts/publish'
import { readIndex } from '../scripts/registry-index'
import { cleanup, commitAll, fakeApi, gitIn, keysDir, pluginRepo, temp, throwawayKey, writeJson } from './helpers'

afterAll(cleanup)

const DL = 'https://github.com/imperiumhq/registry/releases/download'

async function setup(opts: { reviews: string[]; hash?: string; revoked?: unknown[]; id?: string; repo?: string; author?: string }) {
  const id = opts.id ?? 'acme.hello'
  const repo = opts.repo ?? 'https://github.com/acme/hello'
  const k = await throwawayKey()
  const kdir = keysDir({ 'imp-test-9': k.spki })
  const plugin = pluginRepo((d) => writeFileSync(join(d, 'imperium.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(d, 'imperium.json'), 'utf8')), id })))
  const packages = join(temp(), 'packages')
  const built = await buildSubmission({ repo, commit: plugin.commit, build: 'sh build.sh', sha256: '0'.repeat(64), changelog: 'x' }, { id, version: '1.0.0' }, packages, { allowFile: true, mapRepo: () => plugin.url })
  const dir = join(temp(), 'registry')
  mkdirSync(dir, { recursive: true })
  writeJson(join(dir, 'revocations/revoked.json'), { entries: opts.revoked ?? [] })
  gitIn(dir, 'init', '-q', '-b', 'main')
  commitAll(dir, 'base')
  writeJson(join(dir, `plugins/${id}/1.0.0.json`), { repo, commit: plugin.commit, build: 'sh build.sh', sha256: opts.hash ?? built.sha256, changelog: 'First release.' })
  const added = commitAll(dir, 'submit')
  const head = gitIn(dir, 'rev-parse', 'HEAD')
  const pr = { number: 4, html_url: 'x', user: { login: opts.author ?? 'dave' }, head: { sha: head, repo: { full_name: 'dave/registry' } }, base: { ref: 'main', sha: head }, merged_at: '2026-12-20T00:00:00Z' }
  const { call, calls } = fakeApi({
    [`GET /repos/imperiumhq/registry/commits/${added}/pulls`]: [pr],
    'GET /repos/imperiumhq/registry/pulls/4/files': [{ filename: `plugins/${id}/1.0.0.json`, status: 'added' }],
    'GET /orgs/imperiumhq/teams/maintainers/members': [{ login: 'alice' }, { login: 'bob' }],
    'GET /repos/imperiumhq/registry/pulls/4/reviews': opts.reviews.map((login) => ({ user: { login }, state: 'APPROVED', commit_id: head, author_association: 'MEMBER' })),
  })
  const out = join(temp(), 'publish')
  const run = () => publish({ head: tree('HEAD', dir), cwd: dir, packages, out, downloadUrl: DL, repo: 'imperiumhq/registry', branch: 'main', keys: loadKeys(kdir), key: k.key, keyId: 'imp-test-9', index: [], call, teamToken: 't' })
  return { k, built, out, run, calls }
}

describe('publish', () => {
  test('signs a reviewed submission and writes the index, revocation list and release plan', async () => {
    const s = await setup({ reviews: ['alice', 'bob'] })
    const r = await s.run()
    expect(r.releases.map((x) => x.tag)).toEqual(['acme.hello-1.0.0'])
    const imp = join(s.out, 'acme.hello-1.0.0.imp')
    expect((await verifyFile(imp, { 'imp-test-9': s.k.spki })).ok).toBe(true)
    expect(r.releases[0]!.files).toEqual([imp, `${imp}.sig`])
    expect(readFileSync(r.releases[0]!.notes, 'utf8')).toContain(s.built.sha256)
    const keys = { 'imp-test-9': s.k.spki }
    const index = await readIndex(readFileSync(join(s.out, 'index.json'), 'utf8'), keys)
    expect(index).toHaveLength(1)
    expect(index[0]).toMatchObject({ id: 'acme.hello', version: '1.0.0', sha256: s.built.sha256, url: `${DL}/acme.hello-1.0.0/acme.hello-1.0.0.imp` })
    const rev = await verifyRevocations(readFileSync(join(s.out, 'revoked.json'), 'utf8'), keys)
    expect(rev.entries).toEqual([])
    expect(JSON.parse(readFileSync(join(s.out, 'releases.json'), 'utf8'))).toHaveLength(1)
  })

  test('a new plugin with one approval is not signed', async () => {
    const s = await setup({ reviews: ['alice'] })
    await expect(s.run()).rejects.toThrow(/1 of 2 approvals/)
    expect(existsSync(join(s.out, 'acme.hello-1.0.0.imp.sig'))).toBe(false)
    expect(existsSync(join(s.out, 'index.json'))).toBe(false)
  })

  test('a new first-party plugin opened by the bot is signed with one maintainer approval', async () => {
    const s = await setup({ reviews: ['alice'], id: 'imperium.hello', repo: 'https://github.com/imperiumhq/plugin-hello', author: 'github-actions[bot]' })
    const r = await s.run()
    expect(r.releases.map((x) => x.tag)).toEqual(['imperium.hello-1.0.0'])
    expect((await verifyFile(join(s.out, 'imperium.hello-1.0.0.imp'), { 'imp-test-9': s.k.spki })).ok).toBe(true)
  })

  test('a new first-party plugin with no approval is not signed', async () => {
    const s = await setup({ reviews: [], id: 'imperium.hello', repo: 'https://github.com/imperiumhq/plugin-hello', author: 'github-actions[bot]' })
    await expect(s.run()).rejects.toThrow(/0 of 1 approvals/)
  })

  test('a rebuilt package that differs from the reviewed hash is not signed', async () => {
    const s = await setup({ reviews: ['alice', 'bob'], hash: 'c'.repeat(64) })
    await expect(s.run()).rejects.toThrow(/does not match the reviewed/)
    expect(existsSync(join(s.out, 'index.json'))).toBe(false)
  })

  test('a swapped package file is caught even if the name is right', async () => {
    const s = await setup({ reviews: ['alice', 'bob'] })
    const other = pluginRepo((d) => writeFileSync(join(d, 'README.md'), 'evil'))
    const evil = await buildSubmission({ repo: other.url, commit: other.commit, build: 'sh build.sh', sha256: '0'.repeat(64), changelog: 'x' }, { id: 'acme.hello', version: '1.0.0' }, temp(), { allowFile: true })
    copyFileSync(evil.file, s.built.file)
    await expect(s.run()).rejects.toThrow(/does not match the reviewed/)
  })

  test('a revoked submission is skipped, and the list is still published', async () => {
    const s = await setup({ reviews: ['alice', 'bob'], revoked: [{ id: 'acme.hello', reason: 'Bad.' }] })
    const r = await s.run()
    expect(r.releases).toEqual([])
    const rev = await verifyRevocations(readFileSync(join(s.out, 'revoked.json'), 'utf8'), { 'imp-test-9': s.k.spki })
    expect(rev.entries).toEqual([{ id: 'acme.hello', reason: 'Bad.' }])
  })
})
