import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { privateKeyFrom } from './cli'

export type PublicKeys = Record<string, string>

const KEY_ID = /^[a-z0-9][a-z0-9.-]{0,63}$/
const SPKI = /^[A-Za-z0-9+/]+={0,2}$/

export function loadKeys(dir: string): PublicKeys {
  const keys: PublicKeys = {}
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.pub')) continue
    const id = name.slice(0, -4)
    const spki = readFileSync(join(dir, name), 'utf8').trim()
    if (!KEY_ID.test(id) || !SPKI.test(spki)) throw new Error(`keys/${name} is not a key id with a base64 SPKI public key.`)
    keys[id] = spki
  }
  return keys
}

export async function signingKey(env: Record<string, string | undefined>, keys: PublicKeys) {
  const pem = env.REGISTRY_SIGNING_KEY
  const keyId = env.REGISTRY_KEY_ID
  if (!pem || !pem.includes('PRIVATE KEY')) throw new Error('REGISTRY_SIGNING_KEY is not set to a PEM private key.')
  if (!keyId || !KEY_ID.test(keyId)) throw new Error('REGISTRY_KEY_ID is not set to a key id like imp-2026-1.')
  if (!keys[keyId]) throw new Error(`There is no keys/${keyId}.pub, so nothing could check signatures made with ${keyId}.`)
  return { key: await privateKeyFrom(pem), keyId }
}
