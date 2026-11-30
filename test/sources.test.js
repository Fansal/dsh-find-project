import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { catalogCachePath, loadCatalog, searchCatalog, searchNpm } from '../sources.js'

// m09862: the catalog and npm adapters must return the SAME repo shape the
// GitHub path produces (full_name / stargazers_count / updated_at / topics), or
// scoring, spam filtering and self-exclusion silently break for those sources.

const PLUGINS = [
  {
    name: 'dsh-find-plugins',
    title: 'Eray114514/dsh-find-plugins',
    description: { en: 'Find DSH plugins across catalogs.', zh: '在多个目录中搜索 DSH 插件。' },
    homepage: 'https://github.com/Eray114514/dsh-find-plugins',
    repository: { url: 'https://github.com/Eray114514/dsh-find-plugins' },
    metadata: { category: 'tools', keywords: ['search', 'plugin'] },
    versions: [{ version: '0.3.0' }],
  },
  {
    name: 'dsh-other',
    title: 'someone/dsh-other',
    description: { en: 'A session manager.', zh: '会话管理插件。' },
    repository: { url: 'https://github.com/someone/dsh-other' },
    metadata: { category: 'session', keywords: ['session'] },
    versions: [],
  },
]

test('catalogCachePath lives under ~/.dsh/cache', () => {
  assert.equal(catalogCachePath('/home/u'), join('/home/u', '.dsh', 'cache', 'dsh-plugin-catalog.json'))
})

test('loadCatalog serves a fresh cache without touching the network', async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const home = mkdtempSync(join(tmpdir(), 'dsh-find-sources-'))
  const file = catalogCachePath(home)
  mkdirSync(join(home, '.dsh', 'cache'), { recursive: true })
  writeFileSync(file, JSON.stringify({ version: 'v1', plugins: PLUGINS }), 'utf-8')
  let called = false
  const out = await loadCatalog({ home, fetchImpl: async () => { called = true; throw new Error('no') } })
  assert.equal(out.cached, true)
  assert.equal(out.fetched, false)
  assert.equal(out.version, 'v1')
  assert.equal(out.plugins.length, 2)
  assert.equal(called, false)
})

test('loadCatalog fetches and caches when the cache is missing or stale', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-find-sources-'))
  const out = await loadCatalog({
    home,
    fetchImpl: async () => ({ dist: { tarball: 'https://x/catalog.tgz' }, version: 'v2' }),
    extractImpl: async () => PLUGINS,
  })
  assert.equal(out.fetched, true)
  assert.equal(out.version, 'v2')
  assert.equal(out.plugins.length, 2)
  // second call reads the cache it just wrote
  const again = await loadCatalog({ home, fetchImpl: async () => { throw new Error('should not fetch') } })
  assert.equal(again.cached, true)
  assert.equal(again.version, 'v2')
})

test('loadCatalog falls back to a stale cache and never throws', async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const home = mkdtempSync(join(tmpdir(), 'dsh-find-sources-'))
  mkdirSync(join(home, '.dsh', 'cache'), { recursive: true })
  writeFileSync(catalogCachePath(home), JSON.stringify({ version: 'old', plugins: PLUGINS }), 'utf-8')
  // ttlMs -1 forces the cache to look stale regardless of file-mtime clock
  // skew (on Windows mtime can sit a hair in the future of Date.now()).
  const out = await loadCatalog({ home, ttlMs: -1, fetchImpl: async () => { throw new Error('offline') } })
  assert.equal(out.stale, true)
  assert.equal(out.plugins.length, 2)
  assert.match(out.error, /offline/)
})

test('loadCatalog returns an empty list (not an error) when nothing is available', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-find-sources-'))
  const out = await loadCatalog({ home, fetchImpl: async () => { throw new Error('offline') } })
  assert.deepEqual(out.plugins, [])
  assert.match(out.error, /offline/)
})

test('searchCatalog matches keywords and returns the GitHub repo shape', async () => {
  const out = await searchCatalog({}, { keywords: ['plugin'], catalog: { plugins: PLUGINS, version: 'v1' } })
  assert.equal(out.source, 'catalog')
  assert.equal(out.catalogSize, 2)
  assert.equal(out.repos.length, 1)
  const [repo] = out.repos
  assert.equal(repo.full_name, 'Eray114514/dsh-find-plugins')
  assert.equal(repo.html_url, 'https://github.com/Eray114514/dsh-find-plugins')
  // zh description wins (the user's language), and the category becomes a topic
  assert.match(repo.description, /多个目录/)
  assert.deepEqual(repo.topics, ['tools'])
  assert.equal(repo.stargazers_count, 0)
  assert.equal(repo.updated_at, null)
  assert.equal(repo.source, 'catalog')
  assert.match(repo.install, /dsh plugin --profile/)
  assert.equal(repo.relevance, 20)
})

test('searchCatalog scores more hits higher and drops zero-hit entries', async () => {
  const out = await searchCatalog({}, { keywords: ['session', 'manager'], catalog: { plugins: PLUGINS } })
  assert.deepEqual(out.repos.map((r) => r.full_name), ['someone/dsh-other'])
  assert.equal(out.repos[0].relevance, 40)
})

test('searchCatalog on an empty catalog reports the error and no rows', async () => {
  const out = await searchCatalog({}, { keywords: ['x'], catalog: { plugins: [], error: 'offline' } })
  assert.deepEqual(out.repos, [])
  assert.equal(out.error, 'offline')
  assert.equal(out.catalogSize, 0)
})

test('searchNpm maps registry objects and ranks by monthly downloads', async () => {
  const seen = []
  const fetchImpl = async (url) => {
    seen.push(url)
    return {
      ok: true,
      json: async () => ({
        total: 2,
        objects: [
          {
            package: {
              name: 'big-app',
              description: 'a big app',
              keywords: ['desktop', 'app'],
              links: { repository: 'https://github.com/o/big-app.git', homepage: 'https://big.app' },
            },
            downloads: { monthly: 100000 },
            updated: '2026-11-20T10:00:00Z',
          },
          {
            package: { name: 'tiny-app', description: 'tiny', keywords: [], links: { homepage: 'https://tiny.app' } },
            downloads: { monthly: 10 },
            updated: '2026-01-02T00:00:00Z',
          },
        ],
      }),
    }
  }
  const out = await searchNpm({}, { keywords: ['desktop', 'app'], limit: 5, fetchImpl })
  assert.equal(out.source, 'npm')
  assert.equal(out.repos.length, 2)
  assert.match(seen[0], /registry\.npmjs\.org\/-\/v1\/search\?text=desktop%20app/)
  const [big, tiny] = out.repos
  assert.equal(big.full_name, 'o/big-app')
  assert.equal(big.html_url, 'https://github.com/o/big-app.git')
  assert.equal(big.downloads, 100000)
  assert.equal(big.updated_at, '2026-11-20')
  assert.ok(big.relevance > tiny.relevance)
  // a package with no repository falls back to its npm page and its own name
  assert.equal(tiny.full_name, 'tiny-app')
  assert.equal(tiny.html_url, 'https://tiny.app')
  assert.equal(tiny.downloads, 10)
})

test('searchNpm degrades to an empty result on failure', async () => {
  const out = await searchNpm({}, { keywords: ['x'], fetchImpl: async () => ({ ok: false, status: 503 }) })
  assert.deepEqual(out.repos, [])
  assert.match(out.error, /npm search 503/)
})

test('searchNpm without keywords does not call the network', async () => {
  let called = false
  const out = await searchNpm({}, { keywords: [], fetchImpl: async () => { called = true } })
  assert.deepEqual(out.repos, [])
  assert.equal(called, false)
})
