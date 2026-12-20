import { readFileSync, writeFileSync } from 'node:fs'
import { signRevocations, verifyRevocations, type SignedRevocations } from './lib/cli'
import { loadKeys, signingKey, type PublicKeys } from './lib/keys'
import { parseRevocationSource } from './lib/revocations'

export async function buildRevoked(source: string, key: CryptoKey, keyId: string, keys: PublicKeys, issuedAt = new Date()): Promise<SignedRevocations> {
  const p = parseRevocationSource(source)
  if (!p.ok) throw new Error(`revocations/revoked.json has problems:\n${p.problems.map((m) => `- ${m}`).join('\n')}`)
  const signed = await signRevocations(key, keyId, { issuedAt: issuedAt.toISOString(), entries: p.value })
  const back = await verifyRevocations(JSON.stringify(signed), keys)
  if (back.entries.length !== p.value.length) throw new Error('The signed revocation list does not read back the same.')
  return signed
}

if (import.meta.main) {
  const out = process.argv[2] ?? '.out/revoked.json'
  const keys = loadKeys('keys')
  const { key, keyId } = await signingKey(process.env, keys)
  const signed = await buildRevoked(readFileSync('revocations/revoked.json', 'utf8'), key, keyId, keys)
  writeFileSync(out, `${JSON.stringify(signed, null, 2)}\n`)
  console.log(`wrote ${out}`)
}
