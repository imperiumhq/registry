export const SUBMISSION_FILE = /^plugins\/([^/]+)\/([^/]+)\.json$/

export const REVOCATIONS_FILE = 'revocations/revoked.json'

export function submissionPath(file: string): { id: string; version: string } | null {
  const m = SUBMISSION_FILE.exec(file)
  return m ? { id: m[1]!, version: m[2]! } : null
}

export const tagOf = (id: string, version: string) => `${id}-${version}`
