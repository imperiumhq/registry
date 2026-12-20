export type Api = <T = unknown>(path: string, init?: { method?: string; body?: unknown; token?: string; allow404?: boolean }) => Promise<T | null>

export function api(token: string | undefined, base = process.env.GITHUB_API_URL || 'https://api.github.com'): Api {
  return async <T>(path: string, init: { method?: string; body?: unknown; token?: string; allow404?: boolean } = {}) => {
    const auth = init.token ?? token
    const res = await fetch(`${base}${path}`, {
      method: init.method ?? 'GET',
      headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'imperium-registry', ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...(init.body ? { 'content-type': 'application/json' } : {}) },
      body: init.body ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(30_000),
    })
    if (res.status === 404 && init.allow404) return null
    if (!res.ok) throw new ApiError(res.status, `${init.method ?? 'GET'} ${path.split('?')[0]} answered ${res.status}: ${(await res.text()).slice(0, 300)}`)
    if (res.status === 204) return null
    return (await res.json()) as T
  }
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message)
  }
}

export async function all<T>(call: Api, path: string, opts: { token?: string; max?: number } = {}): Promise<T[]> {
  const out: T[] = []
  const max = opts.max ?? 20
  for (let page = 1; page <= max; page++) {
    const sep = path.includes('?') ? '&' : '?'
    const items = (await call<T[]>(`${path}${sep}per_page=100&page=${page}`, { token: opts.token })) ?? []
    out.push(...items)
    if (items.length < 100) break
  }
  return out
}

export function repoParts(full: string) {
  const m = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/.exec(full)
  if (!m) throw new Error(`${full} is not owner/repo.`)
  return { owner: m[1]!, repo: m[2]! }
}
