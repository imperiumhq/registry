import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { pack, type Manifest } from './lib/cli'
import { git } from './lib/git'
import { firstPartyRepo, parseSubmission, submissionPath, type Submission } from './lib/submission'

export type Built = { id: string; version: string; file: string; sha256: string; manifest: Manifest; matches: boolean }

export class BuildError extends Error {}

const BUILD_TIMEOUT = 15 * 60 * 1000

function cleanEnv(home: string): Record<string, string> {
  return { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, LANG: 'C.UTF-8', TZ: 'UTC', CI: 'true', SOURCE_DATE_EPOCH: '0' }
}

function gitEnv(home: string) {
  return { ...cleanEnv(home), GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ASKPASS: '/bin/false', SSH_ASKPASS: '/bin/false' }
}

export type FetchOptions = { allowFile?: boolean; mapRepo?: (url: string) => string }

export function fetchSource(sub: Submission, dir: string, opts: FetchOptions = {}) {
  const home = mkdtempSync(join(tmpdir(), 'registry-home-'))
  const env = gitEnv(home)
  const safe = ['-c', 'credential.helper=', '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', ...(opts.allowFile ? ['-c', 'protocol.file.allow=always'] : [])]
  try {
    mkdirSync(dir, { recursive: true })
    git(['init', '-q', dir], { env })
    git([...safe, 'remote', 'add', 'origin', opts.mapRepo ? opts.mapRepo(sub.repo) : sub.repo], { cwd: dir, env })
    const shallow = git([...safe, 'fetch', '-q', '--no-tags', '--depth', '1', 'origin', sub.commit], { cwd: dir, env, allowFail: true })
    if (!shallow.ok) git([...safe, 'fetch', '-q', '--no-tags', 'origin'], { cwd: dir, env })
    git([...safe, 'checkout', '-q', '--detach', sub.commit], { cwd: dir, env })
    const head = git(['rev-parse', 'HEAD'], { cwd: dir, env }).out.trim()
    if (head !== sub.commit) throw new BuildError(`Checked out ${head}, expected ${sub.commit}.`)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

export async function runBuild(command: string, cwd: string) {
  const home = mkdtempSync(join(tmpdir(), 'registry-build-'))
  try {
    const proc = Bun.spawn(['sh', '-c', command], { cwd, env: cleanEnv(home), stdin: 'ignore', stdout: 'inherit', stderr: 'inherit', timeout: BUILD_TIMEOUT, killSignal: 'SIGKILL' })
    const code = await proc.exited
    if (code !== 0) throw new BuildError(`The build command exited with ${code}${proc.signalCode ? ` (${proc.signalCode})` : ''}.`)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

export function packageRoot(src: string, path?: string) {
  if (!path) return src
  const root = realpathSync(src)
  let dir: string
  try {
    dir = realpathSync(resolve(src, path))
  } catch {
    throw new BuildError(`path ${path} does not exist in the repo after the build.`)
  }
  if (dir !== root && !dir.startsWith(root + sep)) throw new BuildError(`path ${path} points outside the repo.`)
  return dir
}

export async function buildSubmission(sub: Submission, expect: { id: string; version: string }, outDir: string, opts: FetchOptions & { workDir?: string } = {}): Promise<Built> {
  const work = opts.workDir ?? mkdtempSync(join(tmpdir(), 'registry-src-'))
  const src = join(work, 'src')
  fetchSource(sub, src, opts)
  if (sub.build) await runBuild(sub.build, src)
  const dir = packageRoot(src, sub.path)
  mkdirSync(outDir, { recursive: true })
  const file = join(outDir, `${expect.id}-${expect.version}.imp`)
  const r = await pack(dir, { out: file, reproducible: true, firstParty: firstPartyRepo(expect.id, sub.repo) })
  if (r.manifest.id !== expect.id) throw new BuildError(`imperium.json says id ${r.manifest.id}, but the submission is for ${expect.id}.`)
  if (r.manifest.version !== expect.version) throw new BuildError(`imperium.json says version ${r.manifest.version}, but the submission is for ${expect.version}.`)
  return { id: expect.id, version: expect.version, file, sha256: r.sha256, manifest: r.manifest, matches: r.sha256 === sub.sha256 }
}

export async function buildFile(file: string, outDir: string, opts: FetchOptions = {}) {
  const where = submissionPath(file.split(sep).join('/').replace(/^.*?(plugins\/)/, '$1'))
  if (!where) throw new BuildError(`${file} is not at plugins/<id>/<version>.json.`)
  const p = parseSubmission(readFileSync(file, 'utf8'))
  if (!p.ok) throw new BuildError(p.problems.join('\n'))
  return { submission: p.value, built: await buildSubmission(p.value, where, outDir, opts) }
}

if (import.meta.main) {
  const [file, outDir = '.out'] = process.argv.slice(2)
  if (!file) {
    console.error('usage: bun scripts/build.ts plugins/<id>/<version>.json [out-dir]')
    process.exit(2)
  }
  try {
    const { submission, built } = await buildFile(file, outDir)
    writeFileSync(join(outDir, `${built.id}-${built.version}.json`), `${JSON.stringify({ id: built.id, version: built.version, sha256: built.sha256, expected: submission.sha256, matches: built.matches }, null, 2)}\n`)
    console.log(`built ${built.id} ${built.version}`)
    console.log(`sha256   ${built.sha256}`)
    console.log(`expected ${submission.sha256}`)
    if (!built.matches) {
      console.error(`The package hash does not match sha256 in ${file}.`)
      process.exit(1)
    }
  } catch (e) {
    console.error(`error: ${e instanceof Error ? e.message : e}`)
    process.exit(1)
  }
}
