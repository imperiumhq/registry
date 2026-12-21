import { afterAll, describe, expect, test } from 'bun:test'
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildSubmission } from '../scripts/build'
import { parseSig, revokedReason, verifyRevocations } from '../scripts/lib/cli'
import { loadKeys, signingKey } from '../scripts/lib/keys'
import { buildRevoked } from '../scripts/revoked'
import { signImp, SignError } from '../scripts/sign'
import { verifyFile } from '../.cli/cli/imperium-plugin'
import { cleanup, keysDir, pluginRepo, temp, throwawayKey } from './helpers'

const FIRST_PARTY = 'https://github.com/imperiumhq/plugin-hello'

afterAll(cleanup)

async function built() {
  const repo = pluginRepo()
  const r = await buildSubmission({ repo: repo.url, commit: repo.commit, build: 'sh build.sh', sha256: '0'.repeat(64), changelog: 'x' }, { id: 'acme.hello', version: '1.0.0' }, temp(), { allowFile: true })
  return r
}

describe('signImp', () => {
  test('signs and the CLI and SDK verify it', async () => {
    const k = await throwawayKey()
    const keys = loadKeys(keysDir({ 'imp-test-9': k.spki }))
    const b = await built()
    const sig = await signImp(b.file, { id: 'acme.hello', version: '1.0.0', sha256: b.sha256 }, k.key, 'imp-test-9', keys, new Date('2026-12-20T00:00:00Z'))
    const onDisk = parseSig(readFileSync(`${b.file}.sig`, 'utf8'))
    expect(onDisk).toEqual(sig)
    expect(sig).toMatchObject({ keyId: 'imp-test-9', id: 'acme.hello', version: '1.0.0', sha256: b.sha256, signedAt: '2026-12-20T00:00:00.000Z' })
    const v = await verifyFile(b.file, { 'imp-test-9': k.spki })
    expect(v.ok).toBe(true)
  })

  test('refuses a package whose hash is not the reviewed one', async () => {
    const k = await throwawayKey()
    const keys = loadKeys(keysDir({ 'imp-test-9': k.spki }))
    const b = await built()
    await expect(signImp(b.file, { id: 'acme.hello', version: '1.0.0', sha256: 'e'.repeat(64) }, k.key, 'imp-test-9', keys)).rejects.toThrow(SignError)
  })

  test('refuses to sign as another id or version', async () => {
    const k = await throwawayKey()
    const keys = loadKeys(keysDir({ 'imp-test-9': k.spki }))
    const b = await built()
    await expect(signImp(b.file, { id: 'acme.other', version: '1.0.0', sha256: b.sha256 }, k.key, 'imp-test-9', keys)).rejects.toThrow(/not acme.other/)
  })

  test('refuses a signing key that does not match the published public key', async () => {
    const k = await throwawayKey()
    const other = await throwawayKey()
    const keys = loadKeys(keysDir({ 'imp-test-9': other.spki }))
    const b = await built()
    await expect(signImp(b.file, { id: 'acme.hello', version: '1.0.0', sha256: b.sha256 }, k.key, 'imp-test-9', keys)).rejects.toThrow(/REGISTRY_SIGNING_KEY/)
  })

  test('a tampered package fails verification after signing', async () => {
    const k = await throwawayKey()
    const keys = loadKeys(keysDir({ 'imp-test-9': k.spki }))
    const b = await built()
    await signImp(b.file, { id: 'acme.hello', version: '1.0.0', sha256: b.sha256 }, k.key, 'imp-test-9', keys)
    const other = await built()
    const copy = join(temp(), 'acme.hello-1.0.0.imp')
    copyFileSync(other.file, copy)
    const sig = JSON.parse(readFileSync(`${b.file}.sig`, 'utf8'))
    writeFileSync(`${copy}.sig`, JSON.stringify({ ...sig, sha256: 'd'.repeat(64) }))
    const v = await verifyFile(copy, { 'imp-test-9': k.spki })
    expect(v.ok).toBe(false)
  })
})

async function firstParty() {
  const repo = pluginRepo((d) => writeFileSync(join(d, 'imperium.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(d, 'imperium.json'), 'utf8')), id: 'imperium.hello' })))
  return buildSubmission({ repo: FIRST_PARTY, commit: repo.commit, build: 'sh build.sh', sha256: '0'.repeat(64), changelog: 'x' }, { id: 'imperium.hello', version: '1.0.0' }, temp(), { allowFile: true, mapRepo: () => repo.url })
}

describe('first-party signing', () => {
  test('an imperium. id from imperiumhq is signed with the repo as source and verifies', async () => {
    const k = await throwawayKey()
    const keys = loadKeys(keysDir({ 'imp-test-9': k.spki }))
    const b = await firstParty()
    const sig = await signImp(b.file, { id: 'imperium.hello', version: '1.0.0', sha256: b.sha256, repo: FIRST_PARTY }, k.key, 'imp-test-9', keys)
    expect(sig.source).toBe(FIRST_PARTY)
    expect(parseSig(readFileSync(`${b.file}.sig`, 'utf8'))?.source).toBe(FIRST_PARTY)
    expect((await verifyFile(b.file, { 'imp-test-9': k.spki })).ok).toBe(true)
  })

  test('an imperium. id from another repo is not signed', async () => {
    const k = await throwawayKey()
    const keys = loadKeys(keysDir({ 'imp-test-9': k.spki }))
    const b = await firstParty()
    await expect(signImp(b.file, { id: 'imperium.hello', version: '1.0.0', sha256: b.sha256, repo: 'https://github.com/acme/plugin-hello' }, k.key, 'imp-test-9', keys)).rejects.toThrow(/not under https:\/\/github.com\/imperiumhq\//)
    await expect(signImp(b.file, { id: 'imperium.hello', version: '1.0.0', sha256: b.sha256 }, k.key, 'imp-test-9', keys)).rejects.toThrow(SignError)
  })

  test('a third-party package from imperiumhq gets no source field', async () => {
    const k = await throwawayKey()
    const keys = loadKeys(keysDir({ 'imp-test-9': k.spki }))
    const b = await built()
    const sig = await signImp(b.file, { id: 'acme.hello', version: '1.0.0', sha256: b.sha256, repo: FIRST_PARTY }, k.key, 'imp-test-9', keys)
    expect('source' in sig).toBe(false)
    expect(Object.keys(JSON.parse(readFileSync(`${b.file}.sig`, 'utf8'))).sort()).toEqual(['id', 'keyId', 'sha256', 'sig', 'signedAt', 'version'])
  })

  test('the build refuses an imperium. manifest from another repo', async () => {
    const repo = pluginRepo((d) => writeFileSync(join(d, 'imperium.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(d, 'imperium.json'), 'utf8')), id: 'imperium.hello' })))
    await expect(buildSubmission({ repo: 'https://github.com/acme/plugin-hello', commit: repo.commit, build: 'sh build.sh', sha256: '0'.repeat(64), changelog: 'x' }, { id: 'imperium.hello', version: '1.0.0' }, temp(), { allowFile: true, mapRepo: () => repo.url })).rejects.toThrow(/imperium\./)
  })
})

describe('signingKey', () => {
  test('reads the key from env and checks the key id', async () => {
    const k = await throwawayKey()
    const keys = loadKeys(keysDir({ 'imp-test-9': k.spki }))
    expect((await signingKey({ REGISTRY_SIGNING_KEY: k.pem, REGISTRY_KEY_ID: 'imp-test-9' }, keys)).keyId).toBe('imp-test-9')
    await expect(signingKey({ REGISTRY_KEY_ID: 'imp-test-9' }, keys)).rejects.toThrow(/REGISTRY_SIGNING_KEY/)
    await expect(signingKey({ REGISTRY_SIGNING_KEY: k.pem, REGISTRY_KEY_ID: 'imp-2099-1' }, keys)).rejects.toThrow(/keys\/imp-2099-1.pub/)
  })

  test('the real registry key file loads', () => {
    expect(loadKeys(join(import.meta.dir, '..', 'keys'))).toEqual({ 'imp-2026-1': 'MCowBQYDK2VwAyEAWKaRGnLKyziN2W3Gx7nmWgyd3jj3mkOOZ7taeX8PZwE=' })
  })
})

describe('buildRevoked', () => {
  test('signs the list in the SDK format and the panel code reads it', async () => {
    const k = await throwawayKey()
    const keys = loadKeys(keysDir({ 'imp-test-9': k.spki }))
    const source = JSON.stringify({ entries: [{ id: 'acme.hello', versions: '<1.2.1', reason: 'Leaked the console.' }, { sha256: 'a'.repeat(64), reason: 'Bad build.' }, { keyId: 'imp-old-1', reason: 'Retired key.' }] })
    const signed = await buildRevoked(source, k.key, 'imp-test-9', keys, new Date('2026-12-20T00:00:00Z'))
    expect(Object.keys(signed).sort()).toEqual(['keyId', 'payload', 'sig'])
    const list = await verifyRevocations(JSON.stringify(signed), { 'imp-test-9': k.spki })
    expect(list.issuedAt).toBe('2026-12-20T00:00:00.000Z')
    expect(list.entries).toHaveLength(3)
    expect(revokedReason(list.entries, { id: 'acme.hello', version: '1.2.0', sha256: 'f'.repeat(64), keyId: 'imp-test-9' })).toBe('Leaked the console.')
    expect(revokedReason(list.entries, { id: 'acme.hello', version: '1.2.1', sha256: 'f'.repeat(64), keyId: 'imp-test-9' })).toBeNull()
    expect(revokedReason(list.entries, { id: 'acme.x', version: '1.0.0', sha256: 'f'.repeat(64), keyId: 'imp-old-1' })).toBe('Retired key.')
  })

  test('a changed payload no longer verifies', async () => {
    const k = await throwawayKey()
    const keys = loadKeys(keysDir({ 'imp-test-9': k.spki }))
    const signed = await buildRevoked('{"entries":[]}', k.key, 'imp-test-9', keys)
    const forged = { ...signed, payload: signed.payload.replace('"entries":[]', '"entries":[{"id":"acme.hello","reason":"x"}]') }
    await expect(verifyRevocations(JSON.stringify(forged), { 'imp-test-9': k.spki })).rejects.toThrow(/does not match/)
  })

  test('refuses a broken source list', async () => {
    const k = await throwawayKey()
    const keys = loadKeys(keysDir({ 'imp-test-9': k.spki }))
    await expect(buildRevoked('{"entries":[{"reason":""}]}', k.key, 'imp-test-9', keys)).rejects.toThrow(/problems/)
  })
})
