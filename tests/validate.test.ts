import { describe, expect, test } from 'bun:test'
import { parseSubmission, validId, validVersion } from '../scripts/lib/submission'
import { validateChanges, validateTree } from '../scripts/validate'
import { memTree, submission } from './helpers'

const EMPTY_REV = '{ "entries": [] }\n'

describe('parseSubmission', () => {
  test('accepts a full submission and trims text', () => {
    const r = parseSubmission(submission({ path: 'packages/hello', changelog: '  Hi.  ' }))
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.value).toMatchObject({ path: 'packages/hello', changelog: 'Hi.' })
  })

  test('build is optional', () => {
    const r = parseSubmission(JSON.stringify({ ...JSON.parse(submission()), build: undefined }))
    expect(r.ok).toBe(true)
  })

  const bad: [string, Record<string, unknown>][] = [
    ['short commit', { commit: 'abc123' }],
    ['branch as commit', { commit: 'main' }],
    ['uppercase commit', { commit: 'A'.repeat(40) }],
    ['http repo', { repo: 'http://github.com/acme/hello' }],
    ['credentials in repo', { repo: 'https://user:pw@github.com/acme/hello' }],
    ['ssh repo', { repo: 'git@github.com:acme/hello.git' }],
    ['ext transport', { repo: 'ext::sh -c touch% /tmp/pwned' }],
    ['dot dot in repo', { repo: 'https://github.com/acme/../hello' }],
    ['path escape', { path: '../outside' }],
    ['absolute path', { path: '/etc' }],
    ['multi line build', { build: 'bun i\nrm -rf /' }],
    ['missing sha256', { sha256: undefined }],
    ['short sha256', { sha256: 'abc' }],
    ['empty changelog', { changelog: '   ' }],
    ['unknown field', { extra: 1 }],
    ['source instead of repo', { repo: undefined, source: 'https://github.com/acme/hello' }],
  ]
  for (const [name, over] of bad) test(`rejects ${name}`, () => expect(parseSubmission(submission(over)).ok).toBe(false))

  test('rejects non JSON', () => expect(parseSubmission('{').ok).toBe(false))
})

describe('ids and versions', () => {
  test('ids', () => {
    expect(validId('acme.hello')).toBe(true)
    expect(validId('hello')).toBe(false)
    expect(validId('imperium.core')).toBe(false)
    expect(validId('imperium.core', 'https://github.com/acme/core')).toBe(false)
    expect(validId('imperium.core', 'https://github.com/imperiumhq.evil/core')).toBe(false)
    expect(validId('imperium.core', 'https://gitlab.com/imperiumhq/core')).toBe(false)
    expect(validId('imperium.core', 'https://github.com/imperiumhq/plugin-core')).toBe(true)
    expect(validId('acme.hello', 'https://github.com/imperiumhq/plugin-core')).toBe(true)
    expect(validId('Acme.Hello')).toBe(false)
  })
  test('versions', () => {
    expect(validVersion('1.2.0')).toBe(true)
    expect(validVersion('1.2.0-beta.1')).toBe(true)
    expect(validVersion('1.2.0+build.5')).toBe(false)
    expect(validVersion('1.2')).toBe(false)
    expect(validVersion(' 1.2.0')).toBe(false)
  })
})

describe('validateChanges', () => {
  const base = memTree({ 'plugins/acme.hello/1.0.0.json': submission(), 'plugins/acme.hello/1.1.0.json': submission(), 'revocations/revoked.json': EMPTY_REV })

  test('a new plugin', () => {
    const head = memTree({ 'plugins/acme.new/0.1.0.json': submission() })
    const r = validateChanges([{ status: 'A', path: 'plugins/acme.new/0.1.0.json' }], base, head)
    expect(r).toMatchObject({ ok: true, result: { kind: 'submission', id: 'acme.new', version: '0.1.0', newPlugin: true, previous: null } })
  })

  test('a new version of an existing plugin', () => {
    const head = memTree({ 'plugins/acme.hello/1.2.0.json': submission() })
    const r = validateChanges([{ status: 'A', path: 'plugins/acme.hello/1.2.0.json' }], base, head)
    expect(r).toMatchObject({ ok: true, result: { kind: 'submission', newPlugin: false, previous: '1.1.0' } })
  })

  test('a first-party plugin from a repo under imperiumhq', () => {
    const head = memTree({ 'plugins/imperium.steam/0.1.0.json': submission({ repo: 'https://github.com/imperiumhq/plugin-steam' }) })
    const r = validateChanges([{ status: 'A', path: 'plugins/imperium.steam/0.1.0.json' }], base, head)
    expect(r).toMatchObject({ ok: true, result: { kind: 'submission', id: 'imperium.steam', newPlugin: true } })
  })

  test('a first-party id from any other repo', () => {
    const head = memTree({ 'plugins/imperium.steam/0.1.0.json': submission({ repo: 'https://github.com/acme/plugin-steam' }) })
    const r = validateChanges([{ status: 'A', path: 'plugins/imperium.steam/0.1.0.json' }], base, head)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.problems.join('\n')).toMatch(/kept for first-party plugins/)
  })

  const fails: [string, { status: string; path: string }[], Record<string, string>, RegExp][] = [
    ['a downgrade', [{ status: 'A', path: 'plugins/acme.hello/1.0.5.json' }], { 'plugins/acme.hello/1.0.5.json': submission() }, /Downgrades/],
    ['a prerelease below the latest', [{ status: 'A', path: 'plugins/acme.hello/1.1.0-rc.1.json' }], { 'plugins/acme.hello/1.1.0-rc.1.json': submission() }, /Downgrades/],
    ['an edit to a merged submission', [{ status: 'M', path: 'plugins/acme.hello/1.0.0.json' }], { 'plugins/acme.hello/1.0.0.json': submission() }, /never change/],
    ['removing a submission', [{ status: 'D', path: 'plugins/acme.hello/1.0.0.json' }], {}, /never change/],
    ['two versions at once', [{ status: 'A', path: 'plugins/acme.a/1.0.0.json' }, { status: 'A', path: 'plugins/acme.b/1.0.0.json' }], {}, /only one plugin version/],
    ['a submission plus a script change', [{ status: 'A', path: 'plugins/acme.a/1.0.0.json' }, { status: 'M', path: 'scripts/sign.ts' }], { 'plugins/acme.a/1.0.0.json': submission() }, /only add its one file/],
    ['a bad id', [{ status: 'A', path: 'plugins/Hello/1.0.0.json' }], { 'plugins/Hello/1.0.0.json': submission() }, /not a plugin id/],
    ['build metadata in the version', [{ status: 'A', path: 'plugins/acme.a/1.0.0+x.json' }], { 'plugins/acme.a/1.0.0+x.json': submission() }, /not a version/],
    ['a file outside the layout', [{ status: 'A', path: 'plugins/acme.a/notes.txt' }], { 'plugins/acme.a/notes.txt': 'x' }, /plugins\/<id>\/<version>\.json/],
    ['a short commit', [{ status: 'A', path: 'plugins/acme.a/1.0.0.json' }], { 'plugins/acme.a/1.0.0.json': submission({ commit: 'abc' }) }, /40 character/],
    ['a revocation entry with no target', [{ status: 'M', path: 'revocations/revoked.json' }], { 'revocations/revoked.json': JSON.stringify({ entries: [{ reason: 'x' }] }) }, /exactly one/],
    ['a revocation entry with a bad range', [{ status: 'M', path: 'revocations/revoked.json' }], { 'revocations/revoked.json': JSON.stringify({ entries: [{ id: 'acme.a', versions: 'lol', reason: 'x' }] }) }, /range/],
    ['revocations mixed with tooling', [{ status: 'M', path: 'revocations/revoked.json' }, { status: 'M', path: 'README.md' }], { 'revocations/revoked.json': EMPTY_REV }, /only change/],
  ]
  for (const [name, list, files, re] of fails)
    test(`rejects ${name}`, () => {
      const r = validateChanges(list, base, memTree(files))
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.problems.join('\n')).toMatch(re)
    })

  test('the same version again', () => {
    const r = validateChanges([{ status: 'A', path: 'plugins/acme.hello/1.1.0.json' }], memTree({}), memTree({ 'plugins/acme.hello/1.1.0.json': submission() }))
    expect(r.ok).toBe(true)
    const again = validateChanges([{ status: 'A', path: 'plugins/acme.hello/1.1.0.json' }], base, memTree({ 'plugins/acme.hello/1.1.0.json': submission() }))
    expect(again.ok).toBe(false)
  })

  test('a valid revocation change', () => {
    const r = validateChanges([{ status: 'M', path: 'revocations/revoked.json' }], base, memTree({ 'revocations/revoked.json': JSON.stringify({ entries: [{ id: 'acme.hello', versions: '<1.1.0', reason: 'Leaked tokens.' }, { sha256: 'c'.repeat(64), reason: 'Bad build.' }] }) }))
    expect(r).toMatchObject({ ok: true, result: { kind: 'revocations' } })
  })

  test('a tooling change', () => {
    const r = validateChanges([{ status: 'M', path: 'scripts/sign.ts' }], base, memTree({}))
    expect(r).toMatchObject({ ok: true, result: { kind: 'tooling', files: ['scripts/sign.ts'] } })
  })
})

describe('validateTree', () => {
  test('passes a clean tree and flags a broken one', () => {
    expect(validateTree(memTree({ 'plugins/acme.hello/1.0.0.json': submission(), 'revocations/revoked.json': EMPTY_REV }))).toEqual([])
    const problems = validateTree(memTree({ 'plugins/acme.hello/1.0.0.json': submission({ commit: 'x' }), 'plugins/acme.hello/readme.md': 'x' }))
    expect(problems.length).toBe(3)
    expect(validateTree(memTree({ 'plugins/imperium.steam/1.0.0.json': submission({ repo: 'https://github.com/imperiumhq/plugin-steam' }), 'revocations/revoked.json': EMPTY_REV }))).toEqual([])
    expect(validateTree(memTree({ 'plugins/imperium.steam/1.0.0.json': submission(), 'revocations/revoked.json': EMPTY_REV }))).toHaveLength(1)
  })
})
