import { validRange, type RevocationEntry } from './cli'
import type { Parsed } from './submission'

const ID = /^[a-z0-9]+(-[a-z0-9]+)*(\.[a-z0-9]+(-[a-z0-9]+)*)+$/
const KEY_ID = /^[a-z0-9][a-z0-9.-]{0,63}$/
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/

export function parseRevocationSource(text: string): Parsed<RevocationEntry[]> {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch (e) {
    return { ok: false, problems: [`revocations/revoked.json is not valid JSON: ${e instanceof Error ? e.message : e}`] }
  }
  const o = v as { entries?: unknown }
  if (!o || typeof o !== 'object' || Array.isArray(o) || !Array.isArray(o.entries) || Object.keys(o).some((k) => k !== 'entries' && k !== '$schema')) return { ok: false, problems: ['revocations/revoked.json must be { "entries": [...] }.'] }
  const problems: string[] = []
  const entries: RevocationEntry[] = []
  for (const [i, e] of o.entries.entries()) {
    const at = `entries.${i}`
    if (!e || typeof e !== 'object' || Array.isArray(e)) {
      problems.push(`${at} must be an object.`)
      continue
    }
    const r = e as Record<string, unknown>
    for (const k of Object.keys(r)) if (!['sha256', 'id', 'versions', 'keyId', 'reason'].includes(k)) problems.push(`${at}.${k} is not a revocation field.`)
    if (typeof r.reason !== 'string' || !r.reason.trim() || r.reason.length > 500 || CONTROL.test(r.reason)) problems.push(`${at}.reason is required, at most 500 characters. Admins see it.`)
    const targets = ['sha256', 'id', 'keyId'].filter((k) => r[k] !== undefined)
    if (targets.length !== 1) problems.push(`${at} must name exactly one of sha256, id (with optional versions) or keyId.`)
    if (r.sha256 !== undefined && !(typeof r.sha256 === 'string' && /^[0-9a-f]{64}$/.test(r.sha256))) problems.push(`${at}.sha256 must be a 64 character lowercase hex SHA-256.`)
    if (r.id !== undefined && !(typeof r.id === 'string' && ID.test(r.id) && r.id.length <= 48)) problems.push(`${at}.id is not a plugin id.`)
    if (r.versions !== undefined && (r.id === undefined || typeof r.versions !== 'string' || !validRange(r.versions))) problems.push(`${at}.versions must be a semver range like <1.2.1 and needs an id.`)
    if (r.keyId !== undefined && !(typeof r.keyId === 'string' && KEY_ID.test(r.keyId))) problems.push(`${at}.keyId is not a key id.`)
    entries.push({
      reason: String(r.reason ?? '').trim(),
      ...(typeof r.sha256 === 'string' ? { sha256: r.sha256 } : {}),
      ...(typeof r.id === 'string' ? { id: r.id } : {}),
      ...(typeof r.versions === 'string' ? { versions: r.versions } : {}),
      ...(typeof r.keyId === 'string' ? { keyId: r.keyId } : {}),
    })
  }
  return problems.length ? { ok: false, problems } : { ok: true, value: entries }
}
