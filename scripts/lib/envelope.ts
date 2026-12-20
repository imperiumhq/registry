import type { PublicKeys } from './keys'

export type Envelope = { keyId: string; payload: string; sig: string }

export const INDEX_PREFIX = 'imperium-index-v1'

const enc = new TextEncoder()
const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
const tob64 = (b: Uint8Array) => btoa(String.fromCharCode(...b))
const message = (prefix: string, payload: string) => enc.encode(`${prefix}\n${payload}`)

export async function seal(prefix: string, key: CryptoKey, keyId: string, payload: unknown): Promise<Envelope> {
  const text = JSON.stringify(payload)
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, key, message(prefix, text)))
  return { keyId, payload: text, sig: tob64(sig) }
}

export async function open<T>(prefix: string, text: string, keys: PublicKeys): Promise<T> {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    throw new Error('The signed file is not JSON.')
  }
  const e = v as Partial<Envelope>
  if (!e || typeof e !== 'object' || typeof e.keyId !== 'string' || typeof e.payload !== 'string' || typeof e.sig !== 'string') throw new Error('The signed file is not in the expected shape.')
  const spki = Object.hasOwn(keys, e.keyId) ? keys[e.keyId] : undefined
  if (!spki) throw new Error(`The signed file uses ${e.keyId}, which is not in keys/.`)
  const key = await crypto.subtle.importKey('spki', b64(spki), { name: 'Ed25519' }, false, ['verify'])
  const ok = await crypto.subtle.verify({ name: 'Ed25519' }, key, b64(e.sig), message(prefix, e.payload)).catch(() => false)
  if (!ok) throw new Error('The signature on the signed file does not match.')
  return JSON.parse(e.payload) as T
}
