import { generateKeyPairSync } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Api } from '../scripts/lib/github'
import { privateKeyFrom } from '../scripts/lib/cli'
import { git, type Tree } from '../scripts/lib/git'

export const FIXTURE = join(import.meta.dir, 'fixtures', 'example-plugin')

const roots: string[] = []

export function temp(prefix = 'registry-test-') {
  const d = mkdtempSync(join(tmpdir(), prefix))
  roots.push(d)
  return d
}

export function cleanup() {
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true })
}

const ENV = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: tmpdir(), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.net', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.net' }

export function gitIn(dir: string, ...args: string[]) {
  return git(args, { cwd: dir, env: ENV }).out.trim()
}

export function commitAll(dir: string, message = 'c') {
  gitIn(dir, 'add', '-A')
  gitIn(dir, 'commit', '-q', '--allow-empty', '-m', message)
  return gitIn(dir, 'rev-parse', 'HEAD')
}

export function pluginRepo(edit?: (dir: string) => void) {
  const dir = join(temp(), 'plugin')
  cpSync(FIXTURE, dir, { recursive: true })
  edit?.(dir)
  gitIn(dir, 'init', '-q', '-b', 'main')
  const commit = commitAll(dir, 'plugin')
  return { dir, url: `file://${dir}`, commit }
}

export function writeJson(file: string, value: unknown) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}

export async function throwawayKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  return { pem, spki, key: await privateKeyFrom(pem) }
}

export function keysDir(keys: Record<string, string>) {
  const dir = join(temp(), 'keys')
  mkdirSync(dir, { recursive: true })
  for (const [id, spki] of Object.entries(keys)) writeFileSync(join(dir, `${id}.pub`), `${spki}\n`)
  return dir
}

export function memTree(files: Record<string, string>): Tree {
  return {
    read: (p) => (Object.hasOwn(files, p) ? files[p]! : null),
    list(dir) {
      const prefix = `${dir.replace(/\/$/, '')}/`
      const out = new Set<string>()
      for (const f of Object.keys(files)) if (f.startsWith(prefix)) out.add(prefix + f.slice(prefix.length).split('/')[0])
      return [...out].sort()
    },
  }
}

export const SHA_A = 'a'.repeat(40)
export const HASH_A = 'b'.repeat(64)

export function submission(over: Record<string, unknown> = {}) {
  return JSON.stringify({ repo: 'https://github.com/acme/hello', commit: SHA_A, build: 'bun install --frozen-lockfile && bun run build', sha256: HASH_A, changelog: 'First release.', ...over })
}

export type Call = { path: string; method: string; body?: unknown; token?: string }

export function fakeApi(routes: Record<string, unknown | ((c: Call) => unknown)>) {
  const calls: Call[] = []
  const call = (async (path: string, init: { method?: string; body?: unknown; token?: string; allow404?: boolean } = {}) => {
    const c = { path, method: init.method ?? 'GET', body: init.body, token: init.token }
    calls.push(c)
    const bare = path.replace(/[?&]per_page=100&page=\d+$/, '')
    const key = `${c.method} ${bare}`
    const hit = Object.hasOwn(routes, key) ? routes[key] : Object.hasOwn(routes, `${c.method} ${path}`) ? routes[`${c.method} ${path}`] : undefined
    if (hit === undefined) {
      if (init.allow404) return null
      if (c.method !== 'GET') return {}
      throw new Error(`no fake route for ${key}`)
    }
    const v = typeof hit === 'function' ? (hit as (c: Call) => unknown)(c) : hit
    if (v instanceof Error) throw v
    if (v === 404) {
      if (init.allow404) return null
      throw new Error('404')
    }
    if (Array.isArray(v) && /[?&]page=(\d+)/.exec(path)?.[1] !== '1' && /page=/.test(path)) return []
    return v
  }) as Api
  return { call, calls }
}
