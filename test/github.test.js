import { test } from 'node:test'
import assert from 'node:assert/strict'
import { searchRepositories, GithubError, rateLimitHint } from '../github.js'

test('searchRepositories maps github response', async () => {
  const fetchImpl = async (url, init) => ({
    ok: true,
    status: 200,
    json: async () => ({ items: [{ full_name: 'a/b', html_url: 'https://github.com/a/b', description: 'd', stargazers_count: 5, language: 'js', topics: ['x'], updated_at: '2026-01-01T00:00:00Z', fork: true }] }),
  })
  const repos = await searchRepositories('markdown parser', { fetchImpl })
  assert.equal(repos.length, 1)
  assert.equal(repos[0].full_name, 'a/b')
  assert.equal(repos[0].stargazers_count, 5)
  assert.equal(repos[0].fork, true)
})

test('searchRepositories maps fork false when absent', async () => {
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ items: [{ full_name: 'a/b' }] }),
  })
  const repos = await searchRepositories('x', { fetchImpl })
  assert.equal(repos[0].fork, false)
})

test('searchRepositories throws GithubError with status on 403', async () => {
  const fetchImpl = async () => ({ ok: false, status: 403, json: async () => ({ message: 'rate limit' }) })
  await assert.rejects(() => searchRepositories('x', { fetchImpl }), (e) => e instanceof GithubError && e.status === 403)
})

test('searchRepositories maps archived flag', async () => {
  // "Moved to wharfkit/js" stub repos are archived:true — the archived flag is
  // the reliable signal to filter these moved/relocated shells out.
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ items: [{ full_name: 'a/moved', archived: true }, { full_name: 'a/live' }] }),
  })
  const repos = await searchRepositories('x', { fetchImpl })
  assert.equal(repos[0].archived, true)
  assert.equal(repos[1].archived, false)
})

test('searchRepositories 401 sets status 401', async () => {
  const fetchImpl = async () => ({ ok: false, status: 401, json: async () => ({ message: 'bad token' }) })
  await assert.rejects(() => searchRepositories('x', { token: 'bad', fetchImpl }), (e) => e instanceof GithubError && e.status === 401)
})

// m03271: corporate MITM (firewall/AV HTTPS scan) re-signs traffic with a root
// that Windows trusts but node's bundled CA does not -> UNABLE_TO_VERIFY_LEAF_
// SIGNATURE. Surface it as a distinct tls status so the panel can explain it,
// and honor config.tlsAllowUnauthorized as an escape hatch.
test('tls verify failure gets status "tls"', async () => {
  const boom = new TypeError('fetch failed')
  boom.cause = new Error('UNABLE_TO_VERIFY_LEAF_SIGNATURE')
  boom.cause.code = 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'
  const fetchImpl = async () => {
    throw boom
  }
  await assert.rejects(
    () => searchRepositories('x', { fetchImpl }),
    (e) => e instanceof GithubError && e.status === 'tls' && /证书/.test(e.message),
  )
})

test('tlsAllowUnauthorized with injected fetchImpl behaves like plain call', async () => {
  // injected fetchImpl owns the transport entirely; the insecure retry path is
  // rawFetch-only (real E2E on this MITM'd machine covers it live).
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ items: [{ full_name: 'a/b' }] }) })
  const repos = await searchRepositories('x', { fetchImpl, tlsAllowUnauthorized: true })
  assert.equal(repos.length, 1)
})

test('tls error also recognized via cause chain (err.message form)', async () => {
  const boom = new Error('unable to verify the first certificate')
  const fetchImpl = async () => {
    throw boom
  }
  await assert.rejects(() => searchRepositories('x', { fetchImpl }), (e) => e instanceof GithubError && e.status === 'tls')
})

// ---- material fetchers (agent-tool evidence collection) ----

import { fetchRepoReadme, fetchRepoIssues } from '../github.js'

test('fetchRepoReadme requests the raw Accept and returns text', async () => {
  let seenUrl = ''
  let seenAccept = ''
  const fetchImpl = async (url, init) => {
    seenUrl = url
    seenAccept = init.headers.Accept
    return { ok: true, status: 200, text: async () => '# hello readme' }
  }
  const readme = await fetchRepoReadme('a/b', { fetchImpl })
  assert.equal(readme, '# hello readme')
  assert.equal(seenUrl, 'https://api.github.com/repos/a/b/readme')
  assert.equal(seenAccept, 'application/vnd.github.raw')
})

test('fetchRepoReadme sends the bearer token when provided', async () => {
  let seenAuth = null
  const fetchImpl = async (url, init) => {
    seenAuth = init.headers.Authorization
    return { ok: true, status: 200, text: async () => 'x' }
  }
  await fetchRepoReadme('a/b', { fetchImpl, token: 'ghp_t' })
  assert.equal(seenAuth, 'Bearer ghp_t')
})

test('fetchRepoReadme rejects on 404 (no README) with GithubError', async () => {
  const fetchImpl = async () => ({ ok: false, status: 404 })
  await assert.rejects(() => fetchRepoReadme('a/b', { fetchImpl }), (e) => e instanceof GithubError && e.status === 404)
})

test('fetchRepoReadme rejects an invalid repo name', async () => {
  await assert.rejects(() => fetchRepoReadme('not-a-slash-name', {}), (e) => e instanceof GithubError && e.status === 400)
  await assert.rejects(() => fetchRepoReadme('a/b/c', {}), (e) => e instanceof GithubError && e.status === 400)
})

test('fetchRepoIssues sorts by comments, drops PRs, caps at 8, maps fields', async () => {
  let seenUrl = ''
  const fetchImpl = async (url) => {
    seenUrl = url
    const items = []
    for (let i = 0; i < 12; i++) {
      items.push({ title: `issue ${i}`, comments: 10 - i, state: i % 2 ? 'closed' : 'open', html_url: `u${i}`, pull_request: i % 3 === 0 ? {} : undefined })
    }
    return { ok: true, status: 200, json: async () => items }
  }
  const issues = await fetchRepoIssues('a/b', { fetchImpl })
  assert.equal(seenUrl, 'https://api.github.com/repos/a/b/issues?sort=comments&direction=desc&per_page=10&state=all')
  // 12 items - 4 PRs = 8 issues, then capped at 8 anyway
  assert.equal(issues.length, 8)
  assert.equal(issues[0].title, 'issue 1') // first non-PR
  assert.ok(!issues.some((i) => i.title === 'issue 0')) // PR dropped
  assert.equal(issues[0].comments, 9)
  assert.equal(issues[0].state, 'closed')
  assert.equal(issues[0].html_url, 'u1')
})

test('fetchRepoIssues tolerates a non-array response', async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ oops: true }) })
  const issues = await fetchRepoIssues('a/b', { fetchImpl })
  assert.deepEqual(issues, [])
})

// ---- retry / rate-limit surface (m08472-2) ----

const okBody = { items: [{ full_name: 'a/b' }] }

function res(status, headers = {}, body = { message: 'nope' }) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name] ?? null },
    json: async () => body,
  }
}

test('a short Retry-After is waited out and the call succeeds', async () => {
  const waits = []
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    if (calls === 1) return res(429, { 'retry-after': '1' })
    return res(200, {}, okBody)
  }
  const repos = await searchRepositories('x', { fetchImpl, sleep: async (ms) => { waits.push(ms) } })
  assert.equal(calls, 2)
  assert.deepEqual(waits, [1000])
  assert.equal(repos.length, 1)
})

test('a 5xx without advice is retried once after a short pause', async () => {
  const waits = []
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return calls === 1 ? res(502) : res(200, {}, okBody)
  }
  await searchRepositories('x', { fetchImpl, sleep: async (ms) => { waits.push(ms) } })
  assert.equal(calls, 2)
  assert.deepEqual(waits, [500])
})

test('a long Retry-After is not waited out — it surfaces with the hint', async () => {
  const waits = []
  const fetchImpl = async () => res(429, { 'retry-after': '30' })
  await assert.rejects(
    () => searchRepositories('x', { fetchImpl, sleep: async (ms) => { waits.push(ms) } }),
    (e) => {
      assert.ok(e instanceof GithubError)
      assert.equal(e.status, 429)
      assert.equal(e.retryAfterMs, 30_000)
      assert.match(rateLimitHint(e), /限流，约 30 秒后恢复/)
      return true
    },
  )
  assert.deepEqual(waits, [], 'a 30s wait must not block the conversation')
})

test('x-ratelimit-reset becomes the retryAfterMs hint', async () => {
  const reset = Math.floor(Date.now() / 1000) + 12
  const fetchImpl = async () => res(403, { 'x-ratelimit-reset': String(reset) })
  await assert.rejects(
    () => searchRepositories('x', { fetchImpl, sleep: async () => {} }),
    (e) => {
      assert.equal(e.status, 403)
      assert.ok(e.retryAfterMs >= 10_000 && e.retryAfterMs <= 13_000, `got ${e.retryAfterMs}`)
      assert.match(rateLimitHint(e), /约 1[123] 秒后恢复/)
      return true
    },
  )
})

test('a 403 without any timing advice is not retried', async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return res(403)
  }
  await assert.rejects(() => searchRepositories('x', { fetchImpl, sleep: async () => {} }), (e) => e.status === 403)
  assert.equal(calls, 1, 'anonymous quota exhaustion is guesswork — do not sleep')
})

test('a retry that fails again is not retried a third time', async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return res(503)
  }
  await assert.rejects(() => searchRepositories('x', { fetchImpl, sleep: async () => {} }), (e) => e.status === 503)
  assert.equal(calls, 2)
})

test('rateLimitHint is empty without a timing value', () => {
  assert.equal(rateLimitHint(new GithubError(403, 'rate')), '')
  assert.equal(rateLimitHint(null), '')
  assert.equal(rateLimitHint({ retryAfterMs: Number.NaN }), '')
})
