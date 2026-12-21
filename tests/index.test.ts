import { afterAll, describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { buildSubmission } from '../scripts/build'
import { diffPackages, renderDiff, viewFile } from '../scripts/diff'
import { manifestOf } from '../scripts/lib/cli'
import { loadKeys } from '../scripts/lib/keys'
import { pending } from '../scripts/pending'
import { needsFor, notesFor } from '../scripts/publish'
import { entryFor, mergeIndex, packageUrl, previousEntry, readIndex, sealIndex, type IndexEntry } from '../scripts/registry-index'
import { signImp } from '../scripts/sign'
import { cleanup, keysDir, memTree, pluginRepo, submission, temp, throwawayKey } from './helpers'

afterAll(cleanup)

const DL = 'https://github.com/imperiumhq/registry/releases/download'

const entry = (over: Partial<IndexEntry>): IndexEntry => ({ id: 'acme.hello', version: '1.0.0', kind: 'plugin', sha256: 'a'.repeat(64), permissions: ['events'], network: [], keyId: 'imp-test-9', signedAt: '2026-12-01T00:00:00.000Z', repo: 'https://github.com/acme/hello', commit: 'c'.repeat(40), url: packageUrl(DL, 'acme.hello', over.version ?? '1.0.0'), ...over })

describe('index', () => {
  test('package urls match what the panel downloads', () => {
    expect(packageUrl(DL, 'acme.hello', '1.2.0')).toBe('https://github.com/imperiumhq/registry/releases/download/acme.hello-1.2.0/acme.hello-1.2.0.imp')
  })

  test('builds, seals and reads back an index from a signed package', async () => {
    const k = await throwawayKey()
    const keys = loadKeys(keysDir({ 'imp-test-9': k.spki }))
    const repo = pluginRepo()
    const b = await buildSubmission({ repo: repo.url, commit: repo.commit, build: 'sh build.sh', sha256: '0'.repeat(64), changelog: 'x' }, { id: 'acme.hello', version: '1.0.0' }, temp(), { allowFile: true })
    const sig = await signImp(b.file, { id: 'acme.hello', version: '1.0.0', sha256: b.sha256 }, k.key, 'imp-test-9', keys)
    const e = entryFor(sig, b.manifest as never, { repo: repo.url, commit: repo.commit }, DL)
    expect(e).toMatchObject({ id: 'acme.hello', version: '1.0.0', sha256: b.sha256, permissions: ['console.write', 'events'], network: [], keyId: 'imp-test-9', signedAt: sig.signedAt })
    const merged = mergeIndex([entry({ id: 'acme.zed' })], [e], [])
    const sealed = await sealIndex(merged, k.key, 'imp-test-9', new Date('2026-12-20T00:00:00Z'))
    const back = await readIndex(JSON.stringify(sealed), keys)
    expect(back.map((x) => x.id)).toEqual(['acme.hello', 'acme.zed'])
    expect(JSON.parse(sealed.payload).generatedAt).toBe('2026-12-20T00:00:00.000Z')
  })

  test('a tampered or foreign index is refused', async () => {
    const k = await throwawayKey()
    const other = await throwawayKey()
    const keys = loadKeys(keysDir({ 'imp-test-9': k.spki }))
    const sealed = await sealIndex([entry({})], k.key, 'imp-test-9')
    await expect(readIndex(JSON.stringify({ ...sealed, payload: sealed.payload.replace('events', 'files.write') }), keys)).rejects.toThrow(/does not match/)
    const foreign = await sealIndex([entry({})], other.key, 'imp-test-9')
    await expect(readIndex(JSON.stringify(foreign), keys)).rejects.toThrow(/does not match/)
    const unknown = await sealIndex([entry({})], k.key, 'imp-other-1')
    await expect(readIndex(JSON.stringify(unknown), keys)).rejects.toThrow(/not in keys/)
    expect(await readIndex(null, keys)).toEqual([])
  })

  test('merging keeps versions sorted, replaces duplicates and marks revocations', () => {
    const merged = mergeIndex([entry({ version: '1.10.0' }), entry({ version: '1.2.0', revoked: 'old' })], [entry({ version: '1.9.0' }), entry({ version: '1.2.0', sha256: 'e'.repeat(64) })], [{ id: 'acme.hello', versions: '<1.9.0', reason: 'Bad.' }])
    expect(merged.map((e) => e.version)).toEqual(['1.2.0', '1.9.0', '1.10.0'])
    expect(merged[0]).toMatchObject({ sha256: 'e'.repeat(64), revoked: 'Bad.' })
    expect(merged[1]!.revoked).toBeUndefined()
  })

  test('previousEntry and the approvals needed on main', () => {
    const idx = [entry({ version: '1.0.0', permissions: ['events'] }), entry({ version: '1.1.0', permissions: ['events', 'network'], network: ['discord.com'] })]
    expect(previousEntry(idx, 'acme.hello', '1.2.0')!.version).toBe('1.1.0')
    expect(previousEntry(idx, 'acme.hello', '1.0.0')).toBeNull()
    const p = { file: 'plugins/acme.hello/1.2.0.json', id: 'acme.hello', version: '1.2.0', submission: JSON.parse(submission()) }
    const m = (permissions: string[], network: string[]) => ({ id: 'acme.hello', name: 'Hello', version: '1.2.0', engine: '>=1', kind: 'plugin', permissions, network, settings: [] }) as unknown as ReturnType<typeof manifestOf>
    expect(needsFor(idx, p, m(['events', 'network'], ['discord.com'])).needs).toBe(1)
    expect(needsFor(idx, p, m(['events'], [])).needs).toBe(1)
    expect(needsFor(idx, p, m(['events', 'network', 'files.read'], ['discord.com'])).needs).toBe(2)
    expect(needsFor(idx, p, m(['events', 'network'], ['discord.com', 'evil.example'])).needs).toBe(2)
    expect(needsFor([], p, m([], [])).needs).toBe(2)
    expect(notesFor(p, 'f'.repeat(64))).toContain(`SHA-256: ${'f'.repeat(64)}`)
  })

  test('first-party versions need one approval on main, even when new or asking for more', () => {
    const fp = { file: 'plugins/imperium.hello/1.0.0.json', id: 'imperium.hello', version: '1.0.0', submission: JSON.parse(submission({ repo: 'https://github.com/imperiumhq/plugin-hello' })) }
    const m = { id: 'imperium.hello', name: 'Hello', version: '1.0.0', engine: '>=1', kind: 'plugin', permissions: ['files.write'], network: ['x.example'], settings: [] } as unknown as ReturnType<typeof manifestOf>
    expect(needsFor([], fp, m)).toEqual({ needs: 1, why: 'first-party plugin' })
    expect(needsFor([], { ...fp, submission: JSON.parse(submission({ repo: 'https://github.com/acme/plugin-hello' })) }, m).needs).toBe(2)
  })
})

describe('pending', () => {
  test('lists submissions that are not in the signed index yet', () => {
    const head = memTree({ 'plugins/acme.hello/1.0.0.json': submission(), 'plugins/acme.hello/1.1.0.json': submission(), 'plugins/acme.zed/0.1.0.json': submission(), 'revocations/revoked.json': '{"entries":[]}' })
    const list = pending(head, [entry({ version: '1.0.0' })])
    expect(list.map((p) => `${p.id}@${p.version}`)).toEqual(['acme.hello@1.1.0', 'acme.zed@0.1.0'])
  })

  test('refuses to plan from a broken tree', () => {
    expect(() => pending(memTree({ 'plugins/acme.hello/1.0.0.json': '{}', 'revocations/revoked.json': '{"entries":[]}' }), [])).toThrow(/problems/)
  })
})

describe('diff', () => {
  test('shows added permissions, domains and files against the previous package', async () => {
    const v1 = pluginRepo()
    const v2 = pluginRepo((dir) => {
      const m = JSON.parse(readFileSync(`${dir}/imperium.json`, 'utf8'))
      writeFileSync(`${dir}/imperium.json`, JSON.stringify({ ...m, version: '1.1.0', permissions: [...m.permissions, 'network'], network: ['discord.com'] }))
      writeFileSync(`${dir}/CHANGELOG.md`, 'new')
      writeFileSync(`${dir}/README.md`, 'changed')
    })
    const a = await buildSubmission({ repo: v1.url, commit: v1.commit, build: 'sh build.sh', sha256: '0'.repeat(64), changelog: 'x' }, { id: 'acme.hello', version: '1.0.0' }, temp(), { allowFile: true })
    const b = await buildSubmission({ repo: v2.url, commit: v2.commit, build: 'sh build.sh', sha256: '0'.repeat(64), changelog: 'x' }, { id: 'acme.hello', version: '1.1.0' }, temp(), { allowFile: true })
    const d = diffPackages(viewFile(a.file), viewFile(b.file))
    expect(d.addedPermissions).toEqual(['network'])
    expect(d.addedDomains).toEqual(['discord.com'])
    expect(d.files.added).toEqual(['CHANGELOG.md'])
    expect(d.files.changed).toEqual(['README.md', 'imperium.json'])
    const md = renderDiff(d)
    expect(md).toContain('Added permissions: `network`')
    expect(md).toContain('Added network domains: `discord.com`')
    const first = diffPackages(null, viewFile(a.file))
    expect(first.previous).toBeNull()
    expect(renderDiff(first)).toContain('No previous verified version')
  })
})
