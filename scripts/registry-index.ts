import { revokedReason, type RevocationEntry, type SigFile } from './lib/cli'
import { INDEX_PREFIX, open, seal, type Envelope } from './lib/envelope'
import type { PublicKeys } from './lib/keys'
import { tagOf, versionOrder } from './lib/submission'

export type IndexEntry = {
  id: string
  version: string
  kind: 'plugin' | 'theme'
  sha256: string
  permissions: string[]
  network: string[]
  keyId: string
  signedAt: string
  repo: string
  commit: string
  url: string
  revoked?: string
}

export type IndexPayload = { generatedAt: string; plugins: IndexEntry[] }

export const INDEX_TAG = 'registry'

export function packageUrl(downloadUrl: string, id: string, version: string) {
  const tag = tagOf(id, version)
  return `${downloadUrl.replace(/\/+$/, '')}/${tag}/${tag}.imp`
}

export async function readIndex(text: string | null, keys: PublicKeys): Promise<IndexEntry[]> {
  if (text === null) return []
  const p = await open<IndexPayload>(INDEX_PREFIX, text, keys)
  if (!p || !Array.isArray(p.plugins)) throw new Error('index.json has no plugins list.')
  return p.plugins
}

export async function fetchIndex(downloadUrl: string, keys: PublicKeys): Promise<IndexEntry[]> {
  const res = await fetch(`${downloadUrl.replace(/\/+$/, '')}/${INDEX_TAG}/index.json`, { signal: AbortSignal.timeout(30_000) })
  if (res.status === 404) return []
  if (!res.ok) throw new Error(`Fetching the current index.json answered ${res.status}. Not continuing, so it is not replaced by a partial one.`)
  return readIndex(await res.text(), keys)
}

export function entryFor(sig: SigFile, m: { kind: 'plugin' | 'theme'; permissions?: string[]; network?: string[] }, sub: { repo: string; commit: string }, downloadUrl: string): IndexEntry {
  return {
    id: sig.id,
    version: sig.version,
    kind: m.kind,
    sha256: sig.sha256,
    permissions: [...(m.permissions ?? [])].sort(),
    network: [...(m.network ?? [])].sort(),
    keyId: sig.keyId,
    signedAt: sig.signedAt ?? new Date().toISOString(),
    repo: sub.repo,
    commit: sub.commit,
    url: packageUrl(downloadUrl, sig.id, sig.version),
  }
}

export function mergeIndex(previous: IndexEntry[], added: IndexEntry[], revocations: RevocationEntry[]): IndexEntry[] {
  const byKey = new Map<string, IndexEntry>()
  for (const e of [...previous, ...added]) byKey.set(`${e.id}@${e.version}`, { ...e })
  const out = [...byKey.values()].map((e) => {
    const { revoked: _, ...rest } = e
    const reason = revokedReason(revocations, { id: e.id, version: e.version, sha256: e.sha256, keyId: e.keyId })
    return reason ? { ...rest, revoked: reason } : rest
  })
  return out.sort((a, b) => (a.id !== b.id ? (a.id < b.id ? -1 : 1) : versionOrder(a.version, b.version)))
}

export function previousEntry(entries: IndexEntry[], id: string, version: string) {
  return entries.filter((e) => e.id === id && versionOrder(e.version, version) < 0).sort((a, b) => versionOrder(a.version, b.version)).at(-1) ?? null
}

export async function sealIndex(entries: IndexEntry[], key: CryptoKey, keyId: string, generatedAt = new Date()): Promise<Envelope> {
  return seal(INDEX_PREFIX, key, keyId, { generatedAt: generatedAt.toISOString(), plugins: entries } satisfies IndexPayload)
}
