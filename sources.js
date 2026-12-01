import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

// m09862: category → data source. Each adapter returns the SAME repo shape the
// GitHub path produces, so scoring, spam filtering, self-exclusion and the
// comparison brief all keep working without a second code path.
//
// Why these sources:
//   catalog — dsh-plugin-catalog ships the whole DSH plugin index as JSON
//             (name/title/description{en,zh}/repository/metadata.category).
//             No auth, no rate limit, and it is what the market itself reads.
//   npm     — the registry search API is free, unauthenticated, and carries a
//             downloads signal that GitHub has no equivalent for. Good for
//             "应用" (things people install and run).
//   github  — unchanged fallback (github.js), also the only source for skills.

const CATALOG_URL = 'https://registry.npmjs.org/dsh-plugin-catalog/latest'
const CATALOG_TTL_MS = 12 * 3600 * 1000
const CATALOG_MAX_BYTES = 64 * 1024 * 1024
const NPM_SEARCH_URL = 'https://registry.npmjs.org/-/v1/search'

export function catalogCachePath(home = homedir()) {
  return join(home, '.dsh', 'cache', 'dsh-plugin-catalog.json')
}

function readCache(file) {
  try {
    const info = statSync(file)
    const raw = readFileSync(file, 'utf-8')
    const parsed = JSON.parse(raw)
    const plugins = Array.isArray(parsed?.plugins) ? parsed.plugins : null
    if (!plugins) return null
    return { plugins, at: info.mtimeMs, version: parsed.version ?? null }
  } catch {
    return null
  }
}

function writeCache(file, plugins, version) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ version, plugins }), 'utf-8')
  } catch {
    // a cache write failure must never fail the search
  }
}

function pickLatestIndex(meta) {
  // The published tarball holds index.json; jsDelivr serves the same file but
  // resets connections for a 6 MB body on this network, so the tarball is the
  // reliable route (curl handles it, fetch does not).
  return meta?.dist?.tarball ?? null
}

/**
 * Load the DSH plugin catalog, from the on-disk cache when it is fresh.
 * Returns { plugins, version, cached, fetched, stale? } and never throws: an
 * unreachable catalog degrades to an empty list so the caller falls back to
 * GitHub instead of failing the whole search.
 *
 * m11046: a stale cache is served IMMEDIATELY while the refresh runs in the
 * background (stale-while-revalidate). The cold download measures ~40s here,
 * which used to blow the agent tool's 30s budget on every TTL expiry — the
 * refresh was killed before it could write the cache, so the next call timed
 * out too, forever. Only a MISSING cache still downloads synchronously.
 */
export async function loadCatalog({ home = homedir(), ttlMs = CATALOG_TTL_MS, fetchImpl, extractImpl, now = () => Date.now() } = {}) {
  const file = catalogCachePath(home)
  const cached = readCache(file)
  if (cached && now() - cached.at < ttlMs) {
    return { plugins: cached.plugins, version: cached.version, cached: true, fetched: false }
  }
  if (cached) {
    refreshCatalog({ file, fetchImpl, extractImpl }).catch(() => {})
    return { plugins: cached.plugins, version: cached.version, cached: true, fetched: false, stale: true }
  }
  try {
    const fresh = await refreshCatalog({ file, fetchImpl, extractImpl })
    return { plugins: fresh.plugins, version: fresh.version, cached: false, fetched: true }
  } catch (e) {
    return { plugins: [], version: null, cached: false, fetched: false, error: e?.message ?? String(e) }
  }
}

/**
 * Fetch + extract + cache the catalog. Awaited on a cold start, fired and
 * forgotten for the stale-while-revalidate background refresh (m11046).
 */
async function refreshCatalog({ file, fetchImpl, extractImpl }) {
  const meta = await (fetchImpl ?? defaultMetaFetch)(CATALOG_URL)
  const tarball = pickLatestIndex(meta)
  if (!tarball) throw new Error('no tarball')
  const plugins = await (extractImpl ?? defaultExtract)(tarball)
  if (!Array.isArray(plugins) || plugins.length === 0) throw new Error('empty catalog')
  writeCache(file, plugins, meta?.version ?? null)
  return { plugins, version: meta?.version ?? null }
}

async function defaultMetaFetch(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(20000) })
  if (!r.ok) throw new Error(`catalog metadata ${r.status}`)
  return r.json()
}

// Tarball → index.json. Shells out rather than pulling a tar dependency into
// the plugin. Windows ships curl.exe/tar.exe, everywhere else it is curl/tar
// (m11046: the names used to be hardcoded to the .exe pair, which silently
// killed the catalog source — and the category routing — on macOS/Linux).
export function binNames(platform = process.platform) {
  return platform === 'win32'
    ? { curl: 'curl.exe', tar: 'tar.exe' }
    : { curl: 'curl', tar: 'tar' }
}

async function defaultExtract(tarball) {
  const { execFile } = await import('node:child_process')
  const { mkdtemp, rm, readFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const bins = binNames()
  const dir = await mkdtemp(join(tmpdir(), 'dsh-find-catalog-'))
  try {
    const tgz = join(dir, 'catalog.tgz')
    await new Promise((resolve, reject) => {
      // 90s keeps a full cold start (20s metadata + download + extract)
      // inside the agent tool's 120s budget (m11046)
      execFile(bins.curl, ['-sL', '--max-time', '90', '-o', tgz, tarball], (err) => (err ? reject(err) : resolve()))
    })
    const size = statSync(tgz).size
    if (size > CATALOG_MAX_BYTES) throw new Error('catalog tarball too large')
    await new Promise((resolve, reject) => {
      execFile(bins.tar, ['-xzf', tgz, '-C', dir], (err) => (err ? reject(err) : resolve()))
    })
    const idx = join(dir, 'package', 'index.json')
    if (!existsSync(idx)) throw new Error('index.json missing')
    const parsed = JSON.parse(await readFile(idx, 'utf-8'))
    return Array.isArray(parsed?.plugins) ? parsed.plugins : []
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

function catalogRepo(plugin) {
  const url = plugin?.repository?.url ?? plugin?.homepage ?? null
  const fullName = plugin?.title ?? null
  const description = plugin?.description && typeof plugin.description === 'object'
    ? (plugin.description.zh || plugin.description.en || null)
    : (typeof plugin?.description === 'string' ? plugin.description : null)
  const category = plugin?.metadata?.category ?? null
  return {
    full_name: fullName,
    html_url: url,
    description,
    stargazers_count: 0,
    language: null,
    relevance: 0,
    updated_at: null,
    topics: category ? [category] : [],
    // provenance, so the brief can name the source per row
    source: 'catalog',
    install: plugin?.name ? `dsh plugin --profile <profile> add ${plugin.name}` : null,
  }
}

/**
 * Pull "owner/repo" out of the many shapes npm and the catalog publish.
 *
 * m10364: npm's links.repository is usually `git+https://github.com/o/r.git`,
 * and the old `^https?://` strip left the whole URL in full_name — it showed up
 * verbatim in the brief. Handles git+https, git://, ssh, `github:o/r` shorthand.
 */
export function githubRepoName(url) {
  if (typeof url !== 'string') return null
  const s = url.trim()
  if (!s) return null
  const shorthand = s.match(/^github:([\w.-]+)\/([\w.-]+?)(?:\.git)?$/i)
  if (shorthand) return `${shorthand[1]}/${shorthand[2]}`
  const m = s.match(/^(?:git\+)?(?:https?|git|ssh):\/\/(?:[^@/]+@)?(?:www\.)?github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i)
  if (m) return `${m[1]}/${m[2]}`
  return null
}

// Framework and toolchain repos dominate a downloads-ranked search for words
// like "electron" or "tauri", so an app project used to get back the framework
// itself instead of comparable apps. They stay in the list, demoted.
const FRAMEWORK_OWNERS = /^(electron|electron-userland|tauri-apps|nwjs|expo|react-native-community|capacitorjs|ionic-team|neutralinojs|wailsapp|sveltejs|vercel)$/i
const FRAMEWORK_REPOS = /^(electron\/electron|tauri-apps\/tauri|nwjs\/nw\.js|expo\/expo|vercel\/pkg|electron\/fiddle)$/i
const FRAMEWORK_PENALTY = 0.25

function isFrameworkRepo(fullName) {
  if (typeof fullName !== 'string') return false
  if (FRAMEWORK_REPOS.test(fullName)) return true
  const owner = fullName.split('/')[0] ?? ''
  return FRAMEWORK_OWNERS.test(owner)
}

/** Collapse duplicate rows (same repo shipped under several npm packages). */
function dedupeRepos(repos) {
  const seen = new Map()
  for (const repo of repos) {
    const key = repo.full_name ?? repo.html_url
    if (!key) continue
    const prev = seen.get(key)
    if (!prev) {
      seen.set(key, repo)
      continue
    }
    // keep the row with the strongest signal, but never lose a description
    if ((repo.relevance ?? 0) > (prev.relevance ?? 0)) seen.set(key, { ...repo, description: repo.description ?? prev.description })
  }
  return [...seen.values()]
}

/**
 * Search the DSH plugin catalog with the project's keywords.
 * Returns the GitHub-shaped repo list (empty when nothing matches).
 */
export async function searchCatalog(intent, { keywords, limit = 20, home, catalog } = {}) {
  const loaded = catalog ?? (await loadCatalog({ home }))
  const plugins = Array.isArray(loaded?.plugins) ? loaded.plugins : []
  if (plugins.length === 0) return { repos: [], source: 'catalog', error: loaded?.error ?? null, catalogSize: 0 }
  const terms = (Array.isArray(keywords) && keywords.length ? keywords : []).map((w) => String(w).toLowerCase())
  const hays = plugins.map((plugin) => [
    plugin?.name, plugin?.title,
    plugin?.description?.zh, plugin?.description?.en, plugin?.description,
    plugin?.metadata?.category,
    ...(Array.isArray(plugin?.metadata?.keywords) ? plugin.metadata.keywords : []),
  ].filter(Boolean).join(' ').toLowerCase())

  // m10364: plain hit counting gave a common Chinese word like 「应用」 the same
  // weight as a distinctive one, so the catalog's own high-frequency words
  // returned unrelated plugins. Weight each term by inverse document frequency
  // instead: a term present in most entries is nearly worthless as a signal.
  const n = plugins.length
  const weights = terms.map((t) => {
    let df = 0
    for (const hay of hays) if (t && hay.includes(t)) df += 1
    return { term: t, df, idf: t ? Math.log(1 + n / Math.max(1, df)) : 0 }
  })
  const maxIdf = Math.max(...weights.map((w) => w.idf), 1e-9)
  const scored = []
  for (let i = 0; i < plugins.length; i += 1) {
    const hay = hays[i]
    let weight = 0
    let hits = 0
    for (const w of weights) {
      if (w.term && hay.includes(w.term)) {
        weight += w.idf
        hits += 1
      }
    }
    if (hits === 0) continue
    scored.push({ plugin: plugins[i], hits, weight })
  }
  scored.sort((a, b) => b.weight - a.weight || String(a.plugin?.title ?? '').localeCompare(String(b.plugin?.title ?? '')))
  const repos = dedupeRepos(scored.map((x) => ({
    ...catalogRepo(x.plugin),
    // Each matched term is worth up to 20 points, scaled by how informative it
    // is against the most informative term. Matching only ubiquitous words
    // therefore scores low, while a distinctive word scores near its full value.
    relevance: Math.min(100, Math.round((20 * x.weight) / maxIdf)),
  })))
  return {
    repos: repos.slice(0, limit),
    source: 'catalog',
    error: loaded?.error ?? null,
    catalogSize: plugins.length,
    version: loaded?.version ?? null,
  }
}

function npmRepo(obj) {
  const pkg = obj?.package ?? {}
  const repoUrl = typeof pkg.links?.repository === 'string' ? pkg.links.repository : null
  const homepage = typeof pkg.links?.homepage === 'string' ? pkg.links.homepage : null
  // m10364: normalise the repo URL once — full_name is used as a display key
  // and as the evidence lookup key, so it must be exactly "owner/repo".
  const ghName = githubRepoName(repoUrl) ?? githubRepoName(homepage)
  return {
    full_name: ghName ?? pkg.name ?? null,
    html_url: ghName ? `https://github.com/${ghName}` : (repoUrl ?? homepage ?? (pkg.name ? `https://www.npmjs.com/package/${pkg.name}` : null)),
    description: typeof pkg.description === 'string' ? pkg.description : null,
    stargazers_count: 0,
    language: null,
    relevance: 0,
    updated_at: typeof obj?.updated === 'string' ? obj.updated.slice(0, 10) : null,
    topics: Array.isArray(pkg.keywords) ? pkg.keywords.slice(0, 5) : [],
    source: 'npm',
    downloads: obj?.downloads?.monthly ?? null,
    install: pkg.name ? `npm install ${pkg.name}` : null,
  }
}

/**
 * Search the npm registry (free, unauthenticated). The downloads signal is why
 * "应用" routes here: GitHub stars say who looked, downloads say who runs it.
 */
export async function searchNpm(intent, { keywords, limit = 20, fetchImpl } = {}) {
  const terms = (Array.isArray(keywords) && keywords.length ? keywords : []).slice(0, 4).join(' ')
  if (!terms) return { repos: [], source: 'npm', error: null }
  const url = `${NPM_SEARCH_URL}?text=${encodeURIComponent(terms)}&size=${Math.min(50, Math.max(10, limit * 2))}`
  try {
    const r = await (fetchImpl ?? fetch)(url, { signal: AbortSignal.timeout(20000) })
    if (!r.ok) throw new Error(`npm search ${r.status}`)
    const j = await r.json()
    const objects = Array.isArray(j?.objects) ? j.objects : []
    const repos = objects.map(npmRepo).filter((x) => x.full_name || x.html_url)
    for (const repo of repos) {
      const base = repo.downloads ? Math.log10(repo.downloads + 1) * 12 : 0
      // m10364: a framework repo is the ecosystem, not a peer — demote it so
      // real apps surface, without dropping it from the answer.
      repo.relevance = Math.min(100, Math.round(base * (isFrameworkRepo(repo.full_name) ? FRAMEWORK_PENALTY : 1)))
    }
    // m10364: the same repo ships as many platform packages (create-tauri-app
    // filled four slots), so collapse duplicates before trimming to the limit.
    const unique = dedupeRepos(repos).sort((a, b) => (b.relevance ?? 0) - (a.relevance ?? 0))
    return { repos: unique.slice(0, limit), source: 'npm', error: null, total: j?.total ?? null }
  } catch (e) {
    return { repos: [], source: 'npm', error: e?.message ?? String(e), total: null }
  }
}
