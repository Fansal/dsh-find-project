import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { binNames, catalogCachePath, githubRepoName, loadCatalog, searchCatalog, searchNpm } from '../sources.js'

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

test('a stale cache answers immediately while the refresh runs in the background (m11046)', async () => {
  const { mkdirSync, writeFileSync, readFileSync } = await import('node:fs')
  const home = mkdtempSync(join(tmpdir(), 'dsh-find-sources-'))
  mkdirSync(join(home, '.dsh', 'cache'), { recursive: true })
  writeFileSync(catalogCachePath(home), JSON.stringify({ version: 'old', plugins: PLUGINS }), 'utf-8')
  // ttlMs -1 forces the cache to look stale regardless of file-mtime clock
  // skew (on Windows mtime can sit a hair in the future of Date.now()).
  // The fetch never resolves until we allow it: the answer must not wait.
  let allow = null
  const gate = new Promise((resolve) => { allow = resolve })
  const out = await loadCatalog({
    home,
    ttlMs: -1,
    fetchImpl: async () => { await gate; return { dist: { tarball: 'https://x/catalog.tgz' }, version: 'new' } },
    extractImpl: async () => [PLUGINS[0]],
  })
  assert.equal(out.stale, true)
  assert.equal(out.cached, true)
  assert.equal(out.fetched, false)
  assert.equal(out.version, 'old')
  assert.equal(out.plugins.length, 2)
  // the background refresh has not rewritten the cache yet
  assert.equal(JSON.parse(readFileSync(catalogCachePath(home), 'utf-8')).version, 'old')
  allow()
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(JSON.parse(readFileSync(catalogCachePath(home), 'utf-8')).version, 'new')
})

test('a failing background refresh is swallowed and the stale copy stays (m11046)', async () => {
  const { mkdirSync, writeFileSync, readFileSync, utimesSync } = await import('node:fs')
  const home = mkdtempSync(join(tmpdir(), 'dsh-find-sources-'))
  mkdirSync(join(home, '.dsh', 'cache'), { recursive: true })
  const file = catalogCachePath(home)
  writeFileSync(file, JSON.stringify({ version: 'old', plugins: PLUGINS }), 'utf-8')
  // A fresh mtime is NOT stale: readCache uses mtimeMs as the timestamp, and a
  // just-written file sits at (or a hair before) Date.now(), so "now - at < ttl"
  // stays true for any small ttl. The test used to pass ttlMs: -1 and therefore
  // mostly took the FRESH branch, asserting a "stale" flag that was never set
  // (199 of 200 trial runs on Windows). Age the file explicitly instead.
  const past = new Date(Date.now() - 60_000)
  utimesSync(file, past, past)
  const out = await loadCatalog({ home, ttlMs: 1000, fetchImpl: async () => { throw new Error('offline') } })
  assert.equal(out.stale, true)
  assert.equal(out.plugins.length, 2)
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(JSON.parse(readFileSync(catalogCachePath(home), 'utf-8')).version, 'old')
})

test('binNames picks the Windows binaries only on Windows (m11046)', () => {
  assert.deepEqual(binNames('win32'), { curl: 'curl.exe', tar: 'tar.exe' })
  assert.deepEqual(binNames('linux'), { curl: 'curl', tar: 'tar' })
  assert.deepEqual(binNames('darwin'), { curl: 'curl', tar: 'tar' })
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
  // m10364: html_url is rebuilt from the normalised name, so the .git suffix
  // does not leak into a link the user might click.
  assert.equal(big.html_url, 'https://github.com/o/big-app')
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

// ---- m10364: the four quality fixes measured against the real registries ----

test('githubRepoName normalises every repository URL shape npm publishes', () => {
  // npm sends git+https far more often than plain https, and the old regex
  // missed it — the whole URL ended up printed as a repo name.
  assert.equal(githubRepoName('git+https://github.com/electron/notarize.git'), 'electron/notarize')
  assert.equal(githubRepoName('https://github.com/o/r.git'), 'o/r')
  assert.equal(githubRepoName('https://github.com/o/r'), 'o/r')
  assert.equal(githubRepoName('git://github.com/o/r.git'), 'o/r')
  assert.equal(githubRepoName('git+ssh://git@github.com/o/r.git'), 'o/r')
  assert.equal(githubRepoName('github:o/r'), 'o/r')
  assert.equal(githubRepoName('https://gitlab.com/o/r'), null)
  assert.equal(githubRepoName(''), null)
  assert.equal(githubRepoName(null), null)
})

test('searchNpm turns a git+https repository into a clean full_name', async () => {
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({
      objects: [{
        package: {
          name: '@electron/notarize',
          description: 'notarize',
          links: { repository: 'git+https://github.com/electron/notarize.git' },
        },
        downloads: { monthly: 1000 },
        updated: '2026-11-20T00:00:00Z',
      }],
    }),
  })
  const out = await searchNpm({}, { keywords: ['notarize'], fetchImpl })
  assert.equal(out.repos[0].full_name, 'electron/notarize')
  assert.equal(out.repos[0].html_url, 'https://github.com/electron/notarize')
})

test('searchNpm collapses one repo shipped as many packages', async () => {
  // create-tauri-app publishes a package per platform and used to fill four
  // of the top five slots with the same repository.
  const pkg = (name, monthly) => ({
    package: { name, description: `${name} binary`, links: { repository: 'git+https://github.com/tauri-apps/create-tauri-app.git' } },
    downloads: { monthly },
    updated: '2026-11-01T00:00:00Z',
  })
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({
      objects: [pkg('a', 90000), pkg('b', 40000), pkg('c', 20000), {
        package: { name: 'real-app', description: 'a real app', links: { repository: 'https://github.com/someone/real-app' } },
        downloads: { monthly: 5000 },
        updated: '2026-11-01T00:00:00Z',
      }],
    }),
  })
  const out = await searchNpm({}, { keywords: ['tauri', 'app'], limit: 10, fetchImpl })
  const names = out.repos.map((r) => r.full_name)
  assert.equal(names.length, 2, 'the four platform packages collapse into one row')
  assert.deepEqual([...new Set(names)].length, names.length)
  assert.ok(names.includes('tauri-apps/create-tauri-app'))
  assert.ok(names.includes('someone/real-app'))
})

test('searchNpm demotes the framework itself so real apps surface', async () => {
  // The measured failure: searching electron+app returned electron/electron,
  // electron-builder, electron/universal… i.e. the toolchain, not peers.
  const row = (name, repo, monthly) => ({
    package: { name, description: name, links: { repository: repo } },
    downloads: { monthly },
    updated: '2026-11-01T00:00:00Z',
  })
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({
      objects: [
        row('electron', 'git+https://github.com/electron/electron.git', 50000000),
        row('electron-builder', 'git+https://github.com/electron-userland/electron-builder.git', 38000000),
        row('my-notebook', 'https://github.com/someone/my-notebook', 4000),
      ],
    }),
  })
  const out = await searchNpm({}, { keywords: ['electron', 'app'], limit: 10, fetchImpl })
  const byName = new Map(out.repos.map((r) => [r.full_name, r.relevance]))
  const app = byName.get('someone/my-notebook')
  const framework = byName.get('electron/electron')
  assert.ok(app > framework, `the app (${app}) should outrank the framework (${framework})`)
})

test('searchCatalog weights a distinctive term above a ubiquitous one', async () => {
  // Measured failure: 「应用」 appears in most catalog descriptions, so plain
  // hit counting gave unrelated plugins a full score. IDF must separate them.
  const bulk = []
  for (let i = 0; i < 40; i += 1) {
    bulk.push({
      name: `filler-${i}`,
      title: `filler/filler-${i}`,
      description: { zh: '一个桌面应用，支持多种功能。', en: 'A desktop application.' },
      metadata: { category: 'tools' },
    })
  }
  const distinctive = {
    name: 'dsh-video-skills',
    title: 'someone/dsh-video-skills',
    description: { zh: '视频剪辑技能包，提供转场与字幕。', en: 'Video editing skills.' },
    metadata: { category: 'skill' },
  }
  const catalog = { plugins: [...bulk, distinctive] }
  const out = await searchCatalog({}, { keywords: ['应用', '视频'], catalog })
  assert.equal(out.repos[0].full_name, 'someone/dsh-video-skills')
  assert.ok(out.repos[0].relevance > (out.repos[1]?.relevance ?? 0), 'the distinctive term must dominate')
  // entries matching only the ubiquitous word still score, but far lower
  const filler = out.repos.find((r) => r.full_name.startsWith('filler/'))
  assert.ok(filler, 'ubiquitous-word matches are still returned')
  assert.ok(filler.relevance < out.repos[0].relevance)
})
