export class GithubError extends Error {
  constructor(status, message, retryAfterMs = null) {
    super(message)
    this.name = 'GithubError'
    this.status = status
    // m08472-2: when GitHub tells us when to come back, carry it so callers can
    // say "try again in N seconds" instead of a bare "rate limited".
    if (retryAfterMs !== null) this.retryAfterMs = retryAfterMs
  }
}

// review minor: a fresh ProxyAgent per call would leak unclosed connection
// pools on repeated analyzes — cache one agent per proxy URL and reuse it.
const proxyAgents = new Map()

// m03271: corporate MITM (firewall/AV HTTPS scan) re-signs traffic with roots
// Windows trusts but node's bundled CA does not. TLS verification failures get
// status "tls" (distinct panel copy) instead of the generic network error.
const TLS_CODES = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'ERR_TLS_CERT_ALTNAME_INVALID',
])

// m08472-2: GitHub answers 403 for the primary/secondary rate limit and 429 for
// secondary limits; a short burst is common when several queries fire at once.
// Retry ONCE, and only when the wait is short enough that the user is not left
// staring at a spinner — a long wait is reported as a hint instead of blocking.
const MAX_RETRY_WAIT_MS = 3000
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504])

/** GitHub's own advice on when to come back, in ms (null when it says nothing). */
function retryAfterMs(res) {
  const seconds = res?.headers?.get?.('retry-after')
  if (seconds != null) {
    const n = Number(seconds)
    if (Number.isFinite(n) && n >= 0) return Math.round(n * 1000)
  }
  const reset = res?.headers?.get?.('x-ratelimit-reset')
  if (reset != null) {
    const at = Number(reset)
    if (Number.isFinite(at)) return Math.max(0, at * 1000 - Date.now())
  }
  return null
}

/** Wait before retrying this response, or null when it should not be retried. */
function retryDelayFor(res) {
  const advised = retryAfterMs(res)
  if (advised !== null) return advised
  // 5xx without advice: one short pause usually clears a blip.
  if (RETRYABLE_STATUS.has(res.status)) return 500
  // 403 without advice = anonymous quota exhausted; waiting is guesswork.
  return null
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** "（限流，约 12 秒后恢复）" — a hint the caller can show instead of retrying. */
export function rateLimitHint(err) {
  const ms = err?.retryAfterMs
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return ''
  const seconds = Math.max(1, Math.round(ms / 1000))
  return `（限流，约 ${seconds} 秒后恢复）`
}

function isTlsError(err) {
  const codes = [err?.cause?.code, err?.code]
  const texts = [err?.cause?.message, err?.cause?.code, err?.message]
  if (codes.some((c) => typeof c === 'string' && TLS_CODES.has(c))) return true
  return texts.some((t) => typeof t === 'string' && /unable to verify|self.signed|first certificate|certificate has expired/i.test(t))
}

async function insecureDispatcher(proxy) {
  const { Agent, ProxyAgent } = await import('undici')
  const connect = { rejectUnauthorized: false }
  if (proxy) {
    let d = proxyAgents.get('insecure:' + proxy)
    if (!d) {
      d = new ProxyAgent({ uri: proxy, connect })
      proxyAgents.set('insecure:' + proxy, d)
    }
    return d
  }
  let d = proxyAgents.get('insecure:__direct__')
  if (!d) {
    d = new Agent({ connect })
    proxyAgents.set('insecure:__direct__', d)
  }
  return d
}

async function rawFetch(url, init, proxy, tlsAllowUnauthorized) {
  if (proxy) {
    const { fetch: undiciFetch, ProxyAgent } = await import('undici')
    let dispatcher = proxyAgents.get(proxy)
    if (!dispatcher) {
      dispatcher = new ProxyAgent(proxy)
      proxyAgents.set(proxy, dispatcher)
    }
    if (tlsAllowUnauthorized) dispatcher = await insecureDispatcher(proxy)
    return undiciFetch(url, { ...init, dispatcher })
  }
  if (tlsAllowUnauthorized) {
    const { fetch: undiciFetch } = await import('undici')
    const dispatcher = await insecureDispatcher(null)
    return undiciFetch(url, { ...init, dispatcher })
  }
  return globalThis.fetch(url, init)
}

/**
 * One GET with the plugin's error surface (tls / network / status).
 *
 * m08472-2: a retryable response is retried exactly once, and only when the
 * advised wait is short (MAX_RETRY_WAIT_MS). When the wait is longer, the
 * response is thrown with `retryAfterMs` attached so the caller can tell the
 * user how long to wait rather than blocking the conversation on a sleep.
 */
async function request(url, opts = {}, accept = 'application/vnd.github+json') {
  const headers = {
    Accept: accept,
    'X-GitHub-Api-Version': '2022-11-28',
  }
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`
  const init = { method: 'GET', headers }
  const sleep = opts.sleep ?? defaultSleep
  const send = () => (opts.fetchImpl ? opts.fetchImpl(url, init) : rawFetch(url, init, opts.proxy, opts.tlsAllowUnauthorized))

  let res
  for (let attempt = 0; ; attempt += 1) {
    try {
      res = await send()
    } catch (err) {
      if (isTlsError(err)) {
        throw new GithubError('tls', `network-tls: ${err?.cause?.code ?? err?.message ?? String(err)}（HTTPS 证书校验失败）`)
      }
      throw new GithubError(0, `network: ${err?.message ?? String(err)}`)
    }
    if (res.ok || attempt > 0) break
    const delay = retryDelayFor(res)
    if (delay === null || delay > MAX_RETRY_WAIT_MS) break
    await sleep(delay)
  }
  if (res.ok) return res

  const hint = retryAfterMs(res)
  let message = `GitHub API error ${res.status}`
  try {
    const body = await res.json()
    if (body && typeof body.message === 'string') message = body.message
  } catch {
    /* keep default message */
  }
  throw new GithubError(res.status, message, hint)
}

export async function searchRepositories(query, opts = {}) {
  const url = 'https://api.github.com/search/repositories?q=' + encodeURIComponent(query) + '&per_page=20&sort=stars'
  const res = await request(url, opts)
  const data = await res.json()
  const items = Array.isArray(data.items) ? data.items : []
  return items.map((r) => ({
    full_name: r.full_name ?? '',
    html_url: r.html_url ?? '',
    description: r.description ?? null,
    stargazers_count: r.stargazers_count ?? 0,
    language: r.language ?? null,
    topics: Array.isArray(r.topics) ? r.topics : [],
    updated_at: r.updated_at ?? null,
    fork: r.fork === true,
    archived: r.archived === true,
  }))
}

// ---- per-repo material fetchers (agent-tool evidence collection) ----

/** Validate an "owner/repo" full name into an API path segment pair. */
function repoPath(fullName) {
  const parts = String(fullName || '').split('/')
  // exactly two non-empty segments — 'a/b/c' must not slip through as 'a/b'
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new GithubError(400, `invalid repo name: ${String(fullName)}`)
  }
  return `${encodeURIComponent(parts[0])}/${encodeURIComponent(parts[1])}`
}

/** Shared GET plumbing for the material fetchers (same error surface as search). */
function ghGet(url, opts, accept = 'application/vnd.github+json') {
  return request(url, opts ?? {}, accept)
}

/**
 * Fetch a repo's README as raw text (Accept: vnd.github.raw). 404 (no README)
 * surfaces as GithubError status 404 — tool.js treats any failure as
 * "no material" and keeps going with metadata only.
 */
export async function fetchRepoReadme(fullName, opts = {}) {
  // vnd.github.raw makes the README endpoint return the decoded file body
  // instead of the blob-metadata JSON the default Accept would yield.
  const res = await ghGet(`https://api.github.com/repos/${repoPath(fullName)}/readme`, opts, 'application/vnd.github.raw')
  return await res.text()
}

/**
 * Fetch the repo's most-commented issues (its loudest pain points). The
 * issues API also lists PRs — filtered out. Capped at 8: enough signal for
 * a comparison report, bounded prompt size.
 */
export async function fetchRepoIssues(fullName, opts = {}) {
  const res = await ghGet(`https://api.github.com/repos/${repoPath(fullName)}/issues?sort=comments&direction=desc&per_page=10&state=all`, opts)
  const data = await res.json()
  const items = Array.isArray(data) ? data : []
  return items
    .filter((i) => i && typeof i === 'object' && typeof i.title === 'string' && !i.pull_request)
    .slice(0, 8)
    .map((i) => ({
      title: i.title,
      comments: i.comments ?? 0,
      state: i.state ?? null,
      html_url: i.html_url ?? '',
    }))
}

/**
 * m11655: fetch a repo's production dependencies from its raw package.json —
 * one request that lets the comparison see the stack behind each candidate
 * without pulling the whole manifest. Names only (no versions): the point is
 * "do we overlap", not a version matrix.
 */
export async function fetchRepoDependencies(fullName, opts = {}) {
  const res = await ghGet(`https://api.github.com/repos/${repoPath(fullName)}/contents/package.json`, opts, 'application/vnd.github.raw')
  let parsed
  try {
    parsed = JSON.parse(await res.text())
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== 'object') return []
  const deps = parsed.dependencies
  if (!deps || typeof deps !== 'object') return []
  return Object.keys(deps).filter((k) => typeof k === 'string' && k.length > 0)
}

/**
 * m11655: fetch a repo's top-level listing — the first contents page is enough
 * to read the project's shape (src/, docs/, tests/…). Directories sort first so
 * the structure reads before loose files at the root.
 */
export async function fetchRepoTopLevel(fullName, opts = {}) {
  const res = await ghGet(`https://api.github.com/repos/${repoPath(fullName)}/contents/`, opts)
  const data = await res.json()
  const items = Array.isArray(data) ? data : []
  return items
    .filter((e) => e && typeof e === 'object' && typeof e.name === 'string')
    .sort((a, b) => (a.type === 'dir' ? -1 : 1) - (b.type === 'dir' ? -1 : 1) || a.name.localeCompare(b.name))
    .slice(0, 15)
    .map((e) => e.name)
}
