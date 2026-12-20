import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildSubmission, BuildError } from '../scripts/build'
import { readZip, sha256 } from '../scripts/lib/cli'
import { cleanup, pluginRepo, temp } from './helpers'

afterAll(cleanup)

const sub = (repo: { url: string; commit: string }, over: Record<string, unknown> = {}) => ({ repo: repo.url, commit: repo.commit, build: 'sh build.sh', sha256: '0'.repeat(64), changelog: 'x', ...over })
const expectId = { id: 'acme.hello', version: '1.0.0' }

describe('buildSubmission', () => {
  test('builds the same bytes twice from a clean clone', async () => {
    const repo = pluginRepo()
    const a = await buildSubmission(sub(repo), expectId, temp(), { allowFile: true })
    const b = await buildSubmission(sub(repo), expectId, temp(), { allowFile: true })
    expect(a.sha256).toBe(b.sha256)
    expect(sha256(new Uint8Array(readFileSync(a.file))).toString('hex')).toBe(a.sha256)
    expect(readFileSync(a.file).equals(readFileSync(b.file))).toBe(true)
    expect(a.matches).toBe(false)
    const files = [...readZip(new Uint8Array(readFileSync(a.file))).keys()]
    expect(files).toContain('dist/server.js')
    expect(files).toContain('imperium.json')
    expect(files.some((f) => f.startsWith('.git/'))).toBe(false)
    const again = await buildSubmission(sub(repo, { sha256: a.sha256 }), expectId, temp(), { allowFile: true })
    expect(again.matches).toBe(true)
  })

  test('a clone in another place with other mtimes still matches', async () => {
    const one = pluginRepo()
    await Bun.sleep(1100)
    const two = pluginRepo()
    const a = await buildSubmission(sub(one), expectId, temp(), { allowFile: true })
    const b = await buildSubmission(sub(two), expectId, temp(), { allowFile: true })
    expect(a.sha256).toBe(b.sha256)
  })

  test('without the build command the server file is missing', async () => {
    const repo = pluginRepo()
    await expect(buildSubmission(sub(repo, { build: undefined }), expectId, temp(), { allowFile: true })).rejects.toThrow(/dist\/server\.js/)
  })

  test('a failing build command fails the build', async () => {
    const repo = pluginRepo()
    await expect(buildSubmission(sub(repo, { build: 'exit 3' }), expectId, temp(), { allowFile: true })).rejects.toThrow(/exited with 3/)
  })

  test('the build gets no secrets from the environment', async () => {
    const repo = pluginRepo((dir) => writeFileSync(join(dir, 'build.sh'), 'set -e\nmkdir -p dist\ncp src/server.js dist/server.js\nenv > env.txt\n'))
    process.env.REGISTRY_SIGNING_KEY = 'should-not-leak'
    try {
      const out = temp()
      const r = await buildSubmission(sub(repo), expectId, out, { allowFile: true, workDir: join(out, 'work') })
      const env = new TextDecoder().decode(readZip(new Uint8Array(readFileSync(r.file))).get('env.txt'))
      expect(env).not.toContain('should-not-leak')
      expect(env).toContain('SOURCE_DATE_EPOCH=0')
    } finally {
      delete process.env.REGISTRY_SIGNING_KEY
    }
  })

  test('refuses a manifest id or version that does not match the submission', async () => {
    const repo = pluginRepo()
    await expect(buildSubmission(sub(repo), { id: 'acme.other', version: '1.0.0' }, temp(), { allowFile: true })).rejects.toThrow(/says id acme.hello/)
    await expect(buildSubmission(sub(repo), { id: 'acme.hello', version: '2.0.0' }, temp(), { allowFile: true })).rejects.toThrow(/says version 1.0.0/)
  })

  test('packs a subfolder when path is set', async () => {
    const repo = pluginRepo((dir) => {
      mkdirSync(join(dir, 'packages'))
      const inner = join(dir, 'packages', 'hello')
      mkdirSync(inner)
      for (const f of ['imperium.json', 'README.md', 'src', 'build.sh']) renameSync(join(dir, f), join(inner, f))
    })
    const r = await buildSubmission(sub(repo, { path: 'packages/hello', build: 'cd packages/hello && sh build.sh' }), expectId, temp(), { allowFile: true })
    expect([...readZip(new Uint8Array(readFileSync(r.file))).keys()]).toContain('dist/server.js')
  })

  test('refuses a path that escapes the repo through a symlink', async () => {
    const outside = temp()
    const repo = pluginRepo((dir) => Bun.spawnSync(['ln', '-s', outside, join(dir, 'escape')]))
    await expect(buildSubmission(sub(repo, { path: 'escape' }), expectId, temp(), { allowFile: true })).rejects.toThrow(BuildError)
  })

  test('fails on a commit that does not exist', async () => {
    const repo = pluginRepo()
    await expect(buildSubmission(sub(repo, { commit: 'f'.repeat(40) }), expectId, temp(), { allowFile: true })).rejects.toThrow()
  })

  test('file repos are refused unless allowed', async () => {
    const repo = pluginRepo()
    await expect(buildSubmission(sub(repo), expectId, temp())).rejects.toThrow()
    expect(existsSync(repo.dir)).toBe(true)
  })
})
