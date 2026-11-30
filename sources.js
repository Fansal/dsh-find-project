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
 * Returns { plugins, version, cached, fetched } and never throws: an
 * unreachable catalog degrades to an empty list so the caller falls back to
 * GitHub instead of failing the whole search.
 */
export async function loadCatalog({ home = homedir(), ttlMs = CATALOG_TTL_MS, fetchImpl, extractImpl, now = () => Date.now() } = {}) {
  const file = catalogCachePath(home)
  const cached = readCache(file)
  if (cached && now() - cached.at < ttlMs) {
    return { plugins: cached.plugins, version: cached.version, cached: true, fetched: false }
  }
  try {
    const meta = await (fetchImpl ?? defaultMetaFetch)(CATALOG_URL)
    const tarball = pickLatestIndex(meta)
    if (!tarball) throw new Error('no tarball')
    const plugins = await (extractImpl ?? defaultExtract)(tarball)
    if (!Array.isArray(plugins) || plugins.length === 0) throw new Error('empty catalog')
    writeCache(file, plugins, meta?.version ?? null)
    return { plugins, version: meta?.version ?? null, cached: false, fetched: true }
  } catch (e) {
    if (cached) return { plugins: cached.plugins, version: cached.version, cached: true, fetched: false, stale: true, error: e?.message ?? String(e) }
    return { plugins: [], version: null, cached: false, fetched: false, error: e?.message ?? String(e) }
  }
}

async function defaultMetaFetch(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(20000) })
  if (!r.ok) throw new Error(`catalog metadata ${r.status}`)
  return r.json()
}

// Tarball → index.json. Uses tar.exe on Windows / tar elsewhere (both ship with
// the OS in practice) rather than pulling a tar dependency into the plugin.
async function defaultExtract(tarball) {
  const { execFile } = await import('node:child_process')
  const { mkdtemp, rm, readFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-find-catalog-'))
  try {
    const tgz = join(dir, 'catalog.tgz')
    await new Promise((resolve, reject) => {
      execFile('curl.exe', ['-sL', '--max-time', '180', '-o', tgz, tarball], (err) => (err ? reject(err) : resolve()))
    })
    const size = statSync(tgz).size
    if (size > CATALOG_MAX_BYTES) throw new Error('catalog tarball too large')
    await new Promise((resolve, reject) => {
      execFile('tar.exe', ['-xzf', tgz, '-C', dir], (err) => (err ? reject(err) : resolve()))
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
 * Search the DSH plugin catalog with the project's keywords.
 * Returns the GitHub-shaped repo list (empty when nothing matches).
 */
export async function searchCatalog(intent, { keywords, limit = 20, home, catalog } = {}) {
  const loaded = catalog ?? (await loadCatalog({ home }))
  const plugins = Array.isArray(loaded?.plugins) ? loaded.plugins : []
  if (plugins.length === 0) return { repos: [], source: 'catalog', error: loaded?.error ?? null, catalogSize: 0 }
  const terms = (Array.isArray(keywords) && keywords.length ? keywords : []).map((w) => String(w).toLowerCase())
  const scored = []
  for (const plugin of plugins) {
    const hay = [
      plugin?.name, plugin?.title,
      plugin?.description?.zh, plugin?.description?.en, plugin?.description,
      plugin?.metadata?.category,
      ...(Array.isArray(plugin?.metadata?.keywords) ? plugin.metadata.keywords : []),
    ].filter(Boolean).join(' ').toLowerCase()
    let hits = 0
    for (const t of terms) if (t && hay.includes(t)) hits += 1
    if (hits === 0) continue
    scored.push({ plugin, hits })
  }
  scored.sort((a, b) => b.hits - a.hits || String(a.plugin?.title ?? '').localeCompare(String(b.plugin?.title ?? '')))
  return {
    repos: scored.slice(0, limit).map((x) => ({ ...catalogRepo(x.plugin), relevance: Math.min(100, x.hits * 20) })),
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
  return {
    full_name: repoUrl ? repoUrl.replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '') : pkg.name ?? null,
    html_url: repoUrl ?? homepage ?? (pkg.name ? `https://www.npmjs.com/package/${pkg.name}` : null),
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
    for (const repo of repos) repo.relevance = Math.min(100, Math.round((repo.downloads ? Math.log10(repo.downloads + 1) : 0) * 12))
    return { repos: repos.slice(0, limit), source: 'npm', error: null, total: j?.total ?? null }
  } catch (e) {
    return { repos: [], source: 'npm', error: e?.message ?? String(e), total: null }
  }
}
