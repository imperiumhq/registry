import { appendFileSync } from 'node:fs'
import { buildSubmission } from './build'
import { tree, type Tree } from './lib/git'
import { loadKeys } from './lib/keys'
import { parseSubmission, submissionPath, tagOf, versionOrder, type Submission } from './lib/submission'
import { fetchIndex, type IndexEntry } from './registry-index'
import { DEFAULT_DOWNLOAD_URL } from './review'
import { validateTree } from './validate'

export type Pending = { file: string; id: string; version: string; submission: Submission }

export function pending(head: Tree, index: IndexEntry[]): Pending[] {
  const problems = validateTree(head)
  if (problems.length) throw new Error(`The registry tree has problems:\n${problems.map((p) => `- ${p}`).join('\n')}`)
  const signed = new Set(index.map((e) => `${e.id}@${e.version}`))
  const out: Pending[] = []
  for (const dir of head.list('plugins')) {
    for (const file of head.list(dir)) {
      const where = submissionPath(file)!
      if (signed.has(`${where.id}@${where.version}`)) continue
      const p = parseSubmission(head.read(file)!)
      if (p.ok) out.push({ file, ...where, submission: p.value })
    }
  }
  return out.sort((a, b) => (a.id !== b.id ? (a.id < b.id ? -1 : 1) : versionOrder(a.version, b.version)))
}

if (import.meta.main) {
  const cmd = process.argv[2]
  const outDir = process.argv[3] ?? '.out/packages'
  const downloadUrl = process.env.REGISTRY_DOWNLOAD_URL || DEFAULT_DOWNLOAD_URL
  const list = pending(tree('HEAD'), await fetchIndex(downloadUrl, loadKeys('keys')))
  console.log(list.length ? `to sign: ${list.map((p) => tagOf(p.id, p.version)).join(', ')}` : 'nothing new to sign')
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `count=${list.length}\n`)
  if (cmd === 'build') {
    let failed = false
    for (const p of list) {
      try {
        const b = await buildSubmission(p.submission, p, outDir)
        console.log(`${tagOf(p.id, p.version)} sha256 ${b.sha256} ${b.matches ? 'matches' : `DOES NOT MATCH ${p.submission.sha256}`}`)
        if (!b.matches) failed = true
      } catch (e) {
        console.error(`${tagOf(p.id, p.version)} failed to build: ${e instanceof Error ? e.message : e}`)
        failed = true
      }
    }
    if (failed) process.exit(1)
  }
}
