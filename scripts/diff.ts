import { readFileSync } from 'node:fs'
import { manifestOf, readZip, sha256, type Manifest } from './lib/cli'

export type PackageView = { manifest: Manifest; files: Map<string, Uint8Array> }

export type Diff = {
  previous: string | null
  permissions: string[]
  network: string[]
  addedPermissions: string[]
  removedPermissions: string[]
  addedDomains: string[]
  removedDomains: string[]
  files: { added: string[]; removed: string[]; changed: string[]; same: number }
}

export const permissionsOf = (m: Manifest) => (m.kind === 'plugin' ? [...m.permissions].sort() : [])
export const domainsOf = (m: Manifest) => (m.kind === 'plugin' ? [...m.network].sort() : [])

export function view(bytes: Uint8Array): PackageView {
  return { manifest: manifestOf(bytes, { firstParty: true }), files: readZip(bytes) }
}

export const viewFile = (file: string) => view(new Uint8Array(readFileSync(file)))

const hex = (b: Uint8Array) => sha256(b).toString('hex')

export function diffPackages(prev: PackageView | null, next: PackageView): Diff {
  const permissions = permissionsOf(next.manifest)
  const network = domainsOf(next.manifest)
  const oldPerms = prev ? permissionsOf(prev.manifest) : []
  const oldDomains = prev ? domainsOf(prev.manifest) : []
  const added: string[] = []
  const removed: string[] = []
  const changed: string[] = []
  let same = 0
  for (const [name, data] of [...next.files].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const before = prev?.files.get(name)
    if (!before) added.push(name)
    else if (hex(before) !== hex(data)) changed.push(name)
    else same++
  }
  if (prev) for (const name of [...prev.files.keys()].sort()) if (!next.files.has(name)) removed.push(name)
  return {
    previous: prev?.manifest.version ?? null,
    permissions,
    network,
    addedPermissions: permissions.filter((p) => !oldPerms.includes(p)),
    removedPermissions: oldPerms.filter((p) => !permissions.includes(p)),
    addedDomains: network.filter((d) => !oldDomains.includes(d)),
    removedDomains: oldDomains.filter((d) => !network.includes(d)),
    files: { added, removed, changed, same },
  }
}

export const code = (s: string) => `\`${s.replace(/[`\r\n]/g, "'")}\``

const list = (items: string[], empty = 'none') => (items.length ? items.map(code).join(', ') : empty)

export function renderDiff(d: Diff): string {
  const lines: string[] = []
  if (d.previous === null) {
    lines.push('No previous verified version to compare with, so everything below is new.', '')
  } else {
    lines.push(`Compared with the verified ${code(d.previous)} package.`, '')
    lines.push(`- Added permissions: ${list(d.addedPermissions)}`)
    lines.push(`- Removed permissions: ${list(d.removedPermissions)}`)
    lines.push(`- Added network domains: ${list(d.addedDomains)}`)
    lines.push(`- Removed network domains: ${list(d.removedDomains)}`)
    lines.push('')
  }
  const f = d.files
  lines.push(`Files: ${f.added.length} added, ${f.changed.length} changed, ${f.removed.length} removed, ${f.same} unchanged.`, '')
  const section = (title: string, names: string[]) => {
    if (!names.length) return
    const shown = names.slice(0, 200)
    lines.push('<details>', `<summary>${title} (${names.length})</summary>`, '', ...shown.map((n) => `- ${code(n)}`), ...(names.length > shown.length ? [`- and ${names.length - shown.length} more`] : []), '', '</details>', '')
  }
  section('Added files', f.added)
  section('Changed files', f.changed)
  section('Removed files', f.removed)
  return lines.join('\n')
}
