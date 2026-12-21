import { readFileSync, writeFileSync } from 'node:fs'
import { manifestOf, sha256, signPackage, verifySig, type SigFile } from './lib/cli'
import { loadKeys, signingKey, type PublicKeys } from './lib/keys'
import { FIRST_PARTY_SOURCE, firstPartyRepo, isReservedId, parseSubmission, submissionPath } from './lib/submission'

export class SignError extends Error {}

export async function signImp(file: string, expect: { id: string; version: string; sha256: string; repo?: string }, key: CryptoKey, keyId: string, keys: PublicKeys, signedAt = new Date()): Promise<SigFile> {
  const bytes = new Uint8Array(readFileSync(file))
  const hash = sha256(bytes).toString('hex')
  if (hash !== expect.sha256) throw new SignError(`${file} has SHA-256 ${hash}, but the reviewed submission says ${expect.sha256}. Not signing.`)
  const reserved = isReservedId(expect.id)
  if (reserved && !firstPartyRepo(expect.id, expect.repo)) throw new SignError(`${expect.id} is a first-party id, but the submission repo ${expect.repo ?? '(none)'} is not under ${FIRST_PARTY_SOURCE}. Not signing.`)
  const m = manifestOf(bytes, { firstParty: reserved })
  if (m.id !== expect.id || m.version !== expect.version) throw new SignError(`${file} is ${m.id} ${m.version}, not ${expect.id} ${expect.version}. Not signing.`)
  const sig = await signPackage(key, keyId, m.id, m.version, hash, signedAt, reserved ? expect.repo : undefined)
  const check = await verifySig(sig, expect, keys)
  if (!check.ok) throw new SignError(`The new signature does not verify against keys/${keyId}.pub: ${check.reason} Is REGISTRY_SIGNING_KEY the key for ${keyId}?`)
  writeFileSync(`${file}.sig`, `${JSON.stringify(sig, null, 2)}\n`)
  return sig
}

if (import.meta.main) {
  const [file, submission] = process.argv.slice(2)
  if (!file || !submission) {
    console.error('usage: bun scripts/sign.ts <id>-<version>.imp plugins/<id>/<version>.json')
    process.exit(2)
  }
  const where = submissionPath(submission.replace(/^.*?(plugins\/)/, '$1'))
  const p = parseSubmission(readFileSync(submission, 'utf8'))
  if (!where || !p.ok) {
    console.error(`${submission} is not a valid submission.`)
    process.exit(1)
  }
  const keys = loadKeys('keys')
  const { key, keyId } = await signingKey(process.env, keys)
  const sig = await signImp(file, { ...where, sha256: p.value.sha256, repo: p.value.repo }, key, keyId, keys)
  console.log(`signed ${sig.id} ${sig.version} with ${sig.keyId}, wrote ${file}.sig`)
}
