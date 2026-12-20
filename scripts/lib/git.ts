export function git(args: string[], opts: { cwd?: string; env?: Record<string, string>; allowFail?: boolean } = {}) {
  const r = Bun.spawnSync(['git', ...args], { cwd: opts.cwd, env: opts.env ?? (process.env as Record<string, string>), stdout: 'pipe', stderr: 'pipe' })
  const out = r.stdout.toString()
  if (r.exitCode !== 0 && !opts.allowFail) throw new Error(`git ${args[0]} failed: ${r.stderr.toString().trim()}`)
  return { ok: r.exitCode === 0, out }
}

export type Change = { status: string; path: string }

export function changes(base: string, head: string, cwd?: string): Change[] {
  const parts = git(['diff', '--name-status', '--no-renames', '-z', base, head], { cwd }).out.split('\0').filter(Boolean)
  const out: Change[] = []
  for (let i = 0; i + 1 < parts.length; i += 2) out.push({ status: parts[i]!, path: parts[i + 1]! })
  return out
}

export type Tree = { read(path: string): string | null; list(dir: string): string[] }

export function tree(rev: string, cwd?: string): Tree {
  return {
    read(path) {
      const r = git(['show', `${rev}:${path}`], { cwd, allowFail: true })
      return r.ok ? r.out : null
    },
    list(dir) {
      const r = git(['ls-tree', '--name-only', '-z', `${rev}`, `${dir.replace(/\/$/, '')}/`], { cwd, allowFail: true })
      return r.ok ? r.out.split('\0').filter(Boolean) : []
    },
  }
}
