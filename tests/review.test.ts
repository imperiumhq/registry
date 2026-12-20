import { afterAll, describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildSubmission } from '../scripts/build'
import { loadKeys } from '../scripts/lib/keys'
import { compareLink, fetchVerified, review } from '../scripts/review'
import { signImp } from '../scripts/sign'
import { cleanup, commitAll, gitIn, keysDir, pluginRepo, temp, throwawayKey, writeJson } from './helpers'

afterAll(cleanup)

function registry() {
  const dir = join(temp(), 'registry')
  writeJson(join(dir, 'revocations/revoked.json'), { entries: [] })
  writeFileSync(join(dir, 'README.md'), 'x')
  gitIn(join(dir), 'init', '-q', '-b', 'main')
  commitAll(dir, 'base')
  return dir
}

const mapRepo = (u: string) => u.replace('https://example.invalid/', 'file:///')

const KEYS = join(import.meta.dir, '..', 'keys')

describe('review', () => {
  test('a repo that cannot be fetched fails the review', async () => {
    const plugin = pluginRepo()
    const dir = registry()
    writeJson(join(dir, 'plugins/acme.hello/1.0.0.json'), { repo: plugin.url.replace('file://', 'https://example.invalid'), commit: plugin.commit, build: 'sh build.sh', sha256: '0'.repeat(64), changelog: 'First <b>release</b>.' })
    commitAll(dir, 'submit')
    const out = join(temp(), 'out')
    await expect(review({ base: 'HEAD^1', head: 'HEAD', out, keysDir: KEYS, downloadUrl: 'http://127.0.0.1:9', cwd: dir })).rejects.toThrow()
  })

  test('reports the real hash when the submission hash is wrong, then passes once fixed', async () => {
    const plugin = pluginRepo()
    const dir = registry()
    const file = join(dir, 'plugins/acme.hello/1.0.0.json')
    const sub = { repo: `https://example.invalid${plugin.dir}`, commit: plugin.commit, build: 'sh build.sh', sha256: '0'.repeat(64), changelog: 'First <b>release</b>.' }
    writeJson(file, sub)
    commitAll(dir, 'submit')
    const out = join(temp(), 'out')
    const first = await review({ base: 'HEAD^1', head: 'HEAD', out, keysDir: KEYS, downloadUrl: 'http://127.0.0.1:9', cwd: dir, allowFile: true, mapRepo })
    expect(first.summary).toMatchObject({ kind: 'submission', id: 'acme.hello', version: '1.0.0', matches: false, newPlugin: true, needsApprovals: 2, permissions: ['console.write', 'events'], network: [] })
    expect(first.summary.problems![0]).toContain(first.summary.sha256!)
    expect(first.markdown).toContain('does not match')
    expect(first.markdown).toContain('&lt;b&gt;release&lt;/b&gt;')
    expect(JSON.parse(readFileSync(join(out, 'summary.json'), 'utf8')).sha256).toBe(first.summary.sha256)

    writeJson(file, { ...sub, sha256: first.summary.sha256 })
    gitIn(dir, 'commit', '-q', '-a', '--amend', '--no-edit')
    const second = await review({ base: 'HEAD^1', head: 'HEAD', out: join(temp(), 'out2'), keysDir: KEYS, downloadUrl: 'http://127.0.0.1:9', cwd: dir, allowFile: true, mapRepo })
    expect(second.summary.matches).toBe(true)
    expect(second.summary.problems).toBeUndefined()
    expect(second.markdown).toContain('**New plugin.** Needs 2 maintainer approvals.')
  })

  test('a broken pull request gets a summary listing the problems', async () => {
    const dir = registry()
    writeJson(join(dir, 'plugins/acme.hello/1.0.0.json'), { repo: 'https://github.com/acme/hello', commit: 'main', sha256: '0'.repeat(64), changelog: 'x' })
    writeFileSync(join(dir, 'README.md'), 'changed')
    commitAll(dir, 'bad')
    const r = await review({ base: 'HEAD^1', head: 'HEAD', out: join(temp(), 'out'), keysDir: KEYS, downloadUrl: 'http://127.0.0.1:9', cwd: dir })
    expect(r.summary.kind).toBe('invalid')
    expect(r.markdown).toContain('Validation failed')
  })

  test('a tooling change needs two approvals', async () => {
    const dir = registry()
    writeFileSync(join(dir, 'README.md'), 'changed')
    commitAll(dir, 'docs')
    const r = await review({ base: 'HEAD^1', head: 'HEAD', out: join(temp(), 'out'), keysDir: KEYS, downloadUrl: 'http://127.0.0.1:9', cwd: dir })
    expect(r.summary).toEqual({ kind: 'tooling', needsApprovals: 2 })
  })

  test('diffs against the signed previous version and asks for two approvals only when something new is asked for', async () => {
    const k = await throwawayKey()
    const keys = keysDir({ 'imp-test-9': k.spki })
    const v1 = pluginRepo()
    const built = await buildSubmission({ repo: v1.url, commit: v1.commit, build: 'sh build.sh', sha256: '0'.repeat(64), changelog: 'x' }, { id: 'acme.hello', version: '1.0.0' }, temp(), { allowFile: true })
    await signImp(built.file, { id: 'acme.hello', version: '1.0.0', sha256: built.sha256 }, k.key, 'imp-test-9', loadKeys(keys))
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname
        if (path === '/acme.hello-1.0.0/acme.hello-1.0.0.imp') return new Response(Bun.file(built.file))
        if (path === '/acme.hello-1.0.0/acme.hello-1.0.0.imp.sig') return new Response(Bun.file(`${built.file}.sig`))
        return new Response('no', { status: 404 })
      },
    })
    try {
      const url = `http://127.0.0.1:${server.port}`
      expect(await fetchVerified(url, 'acme.hello', '1.0.0', loadKeys(keysDir({ 'imp-test-9': (await throwawayKey()).spki })))).toBeNull()
      expect(await fetchVerified(url, 'acme.hello', '1.0.0', loadKeys(keys))).not.toBeNull()

      const run = async (edit: (m: Record<string, unknown>) => Record<string, unknown>) => {
        const v2 = pluginRepo((d) => writeFileSync(join(d, 'imperium.json'), JSON.stringify(edit({ ...JSON.parse(readFileSync(join(d, 'imperium.json'), 'utf8')), version: '1.1.0' }))))
        const dir = registry()
        writeJson(join(dir, 'plugins/acme.hello/1.0.0.json'), { repo: `https://example.invalid${v1.dir}`, commit: v1.commit, build: 'sh build.sh', sha256: built.sha256, changelog: 'x' })
        commitAll(dir, 'v1')
        writeJson(join(dir, 'plugins/acme.hello/1.1.0.json'), { repo: `https://example.invalid${v2.dir}`, commit: v2.commit, build: 'sh build.sh', sha256: '0'.repeat(64), changelog: 'y' })
        commitAll(dir, 'v2')
        return review({ base: 'HEAD^1', head: 'HEAD', out: join(temp(), 'out'), keysDir: keys, downloadUrl: url, cwd: dir, allowFile: true, mapRepo })
      }
      const quiet = await run((m) => m)
      expect(quiet.summary).toMatchObject({ newPlugin: false, previous: '1.0.0', previousVerified: true, needsApprovals: 1, addedPermissions: [], addedDomains: [] })
      expect(quiet.markdown).toContain('Changed files (1)')
      const louder = await run((m) => ({ ...m, permissions: [...(m.permissions as string[]), 'network'], network: ['discord.com'] }))
      expect(louder.summary).toMatchObject({ needsApprovals: 2, addedPermissions: ['network'], addedDomains: ['discord.com'] })
    } finally {
      server.stop(true)
    }
  })

  test('compare links', () => {
    expect(compareLink('https://github.com/acme/hello', 'a', 'b')).toBe('https://github.com/acme/hello/compare/a...b')
    expect(compareLink('https://github.com/acme/hello.git', 'a', 'b')).toBe('https://github.com/acme/hello/compare/a...b')
    expect(compareLink('https://gitlab.com/acme/hello', 'a', 'b')).toBe('https://gitlab.com/acme/hello/-/compare/a...b')
    expect(compareLink('https://example.net/acme/hello', 'a', 'b')).toBeNull()
  })
})
