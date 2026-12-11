// m07114: agent-facing tool for dsh-find-project (「Agent 工具」).
//
// The tool is registered whenever the host provides @deepseek-ai/dsh-tools
// (see index.js loadDshTools), but every call re-reads config.agentTool.enabled
// — the settings switch takes effect immediately, no restart needed. Default
// OFF. When enabled the calling agent IS the model, so this path never talks
// to the session model: pure heuristic queries → GitHub search → ranked
// results rendered as conversation-ready text.
//
// Lossless-JSON note: the tool framework snapshot-validates the execute return
// (undefined fields are silently dropped and then fail the round-trip check),
// so every field below is either always present or explicitly null.

import { loadConfig } from './config.js'
import { analyzeProject, applyFilters, searchAll } from './analyze.js'
import { GithubError, searchRepositories } from './github.js'
import { classifyProject, planSources } from './classify.js'
import { fetchRepoDependencies, fetchRepoIssues, fetchRepoReadme, fetchRepoTopLevel } from './github.js'
import { buildSearchQueries } from './query.js'
import { extractKeywords, isCjkToken, readProjectIntent } from './intent.js'
import { sanitizeText } from './query.js'
import { filterSpamRepos, rankRepos, sortRepos } from './score.js'
import { summarizeRepo } from './summarize.js'
import { searchCatalog, searchNpm } from './sources.js'

export const AGENT_TOOL_NAME = 'find_similar_repos'
// Conversation display budget: 8 items is readable in a chat turn; the panel
// (limit 10-50 + load-more) remains the place for deep dives.
export const AGENT_TOOL_DEFAULT_LIMIT = 8
export const AGENT_TOOL_MAX_LIMIT = 20
// m07607: how many candidates get README/issue evidence pulled for the
// side-by-side comparison. Each one costs 2 extra GitHub requests.
//
// m07952-2: kept at 2, not 3. One call already spends up to 5 search requests
// (MAX_QUERIES), so 3 candidates made 11 — one over the anonymous budget of
// 10/min, meaning a user without a token hit 403 on their very first call.
// 5 + 2*2 = 9 stays inside the budget.
export const COMPARE_EVIDENCE_COUNT = 2
const README_EXCERPT_CHARS = 1200
// m11655: conversation budget for the rendered brief. The JSON result is
// unbounded (full evidence + all rows), but the text handed to the model is
// capped so a long brief cannot flood the turn. Cutting order is documented
// next to the renderer: cheapest signal to lose first, the comparison
// template last.
const RENDER_MAX_CHARS = 14_000
const README_RENDER_CHARS = 700

/** A non-positive/absent limit falls back to the default, never to zero rows. */
export function normalizeAgentLimit(v) {
  const n = v === null || v === undefined || v === '' ? NaN : Number(v)
  if (!Number.isFinite(n) || n < 1) return AGENT_TOOL_DEFAULT_LIMIT
  return Math.min(AGENT_TOOL_MAX_LIMIT, Math.floor(n))
}

/** Parse the agent's free-form keyword string into a clean term list (≤8). */
export function parseAgentKeywords(raw) {
  return [...new Set(
    String(raw ?? '')
      .split(/[\s,，、]+/)
      .map((w) => sanitizeText(w))
      .filter(Boolean),
  )].slice(0, 8)
}

/**
 * m07607: pull README + top issues for the leading candidates so the agent can
 * compare them against the project instead of just listing them. Every item is
 * best-effort: a failed fetch degrades to null/[] and the comparison still runs
 * on metadata alone.
 */
async function collectEvidence(repos, config, opts) {
  const top = repos.slice(0, COMPARE_EVIDENCE_COUNT).filter((r) => r.full_name)
  if (!top.length) return []
  const fetchReadme = opts.fetchReadme ?? fetchRepoReadme
  const fetchIssues = opts.fetchIssues ?? fetchRepoIssues
  const fetchDependencies = opts.fetchDependencies ?? fetchRepoDependencies
  const fetchTopLevel = opts.fetchTopLevel ?? fetchRepoTopLevel
  const fetchOpts = {
    token: config.token,
    proxy: config.proxy,
    tlsAllowUnauthorized: config.tlsAllowUnauthorized === true,
  }
  // m11655: dependencies and the top-level listing cost one extra request each
  // and only matter for a side-by-side architecture comparison — token users
  // get them, anonymous users keep the 2-request budget untouched.
  const withExtras = typeof config.token === 'string' && config.token.trim() !== ''
  return await Promise.all(
    top.map(async (r) => {
      const material = await Promise.all([
        Promise.resolve()
          .then(() => fetchReadme(r.full_name, fetchOpts))
          .catch(() => null),
        Promise.resolve()
          .then(() => fetchIssues(r.full_name, fetchOpts))
          .catch(() => null),
        withExtras
          ? Promise.resolve()
              .then(() => fetchDependencies(r.full_name, fetchOpts))
              .catch(() => null)
          : null,
        withExtras
          ? Promise.resolve()
              .then(() => fetchTopLevel(r.full_name, fetchOpts))
              .catch(() => null)
          : null,
      ])
      const [readme, issues, dependencies, topLevel] = material
      const text = typeof readme === 'string' ? readme.trim() : ''
      return {
        full_name: r.full_name,
        readme_excerpt: text ? text.slice(0, README_EXCERPT_CHARS) : null,
        top_issues: Array.isArray(issues)
          ? issues.slice(0, 8).map((i) => ({
              title: typeof i?.title === 'string' ? i.title : null,
              comments: i?.comments ?? 0,
            }))
          : [],
        dependencies: Array.isArray(dependencies) ? dependencies.slice(0, 12) : null,
        top_level: Array.isArray(topLevel) ? topLevel.slice(0, 15) : null,
      }
    }),
  )
}

/**
 * m07607: the project's own GitHub repo is a useless comparison partner (it is
 * always the top hit for its own name), so it is dropped before ranking output
 * and before evidence collection. Derived from the git remote only — a name
 * match alone is too fuzzy to exclude on.
 */
export function selfFullName(remote) {
  const m = /github\.com[/:]([^/]+)\/([^/#?]+)/i.exec(String(remote ?? ''))
  if (!m) return null
  const repo = m[2].replace(/\.git$/i, '')
  if (!m[1] || !repo) return null
  return `${m[1]}/${repo}`.toLowerCase()
}

/** Drop the caller's own repository from the candidate list (case-insensitive). */
export function dropSelfRepos(repos, remote) {
  const self = selfFullName(remote)
  if (!self || !Array.isArray(repos)) return repos
  return repos.filter((r) => String(r?.full_name ?? '').toLowerCase() !== self)
}

/**
 * m09862: classification needs the intent, but a missing/unreadable directory
 * must not blow up before the normal error mapping runs — analyzeProject still
 * owns the no-project/no-metadata messages.
 */
async function readIntentSafe(path, opts) {
  const read = opts.readIntent ?? readProjectIntent
  try {
    return await read(path)
  } catch {
    return {}
  }
}

/**
 * m09862: search the category's own source first. A hit means GitHub is never
 * called, which is the whole point — the catalog and npm need no token and no
 * rate-limit budget. A miss (or a source error) falls through to GitHub.
 *
 * Returns { repos, source, note } where source is the source that answered, or
 * null when nothing matched and the caller should use the GitHub path.
 */
async function searchOwnSource(category, intent, { keywords, limit, config, opts }) {
  const terms = keywords.length ? keywords : extractKeywords(intent)
  // m10364: the catalog answers skills too — it carries 221 entries under
  // metadata.category "skill", so routing skills there avoids GitHub quota.
  if (category === 'dsh-plugin' || category === 'skill') {
    const catalog = opts.catalog ?? null
    const found = await (opts.searchCatalog ?? searchCatalog)(intent, { keywords: terms, limit, catalog })
    if (Array.isArray(found?.repos) && found.repos.length) {
      const size = found.catalogSize ?? catalog?.plugins?.length ?? 0
      return {
        repos: found.repos,
        source: 'catalog',
        note: `DSH 插件目录（${size} 条${found.version ? `，${found.version}` : ''}）`,
      }
    }
    return { repos: [], source: null, note: found?.error ? `插件目录不可用（${found.error}）→ 改用 GitHub` : '插件目录无匹配 → 改用 GitHub' }
  }
  if (category === 'app') {
    const found = await (opts.searchNpm ?? searchNpm)(intent, { keywords: terms, limit, fetchImpl: config.__fetchImpl })
    if (Array.isArray(found?.repos) && found.repos.length) {
      return { repos: found.repos, source: 'npm', note: `npm registry（按月下载量排序）` }
    }
    return { repos: [], source: null, note: found?.error ? `npm 搜索不可用（${found.error}）→ 改用 GitHub` : 'npm 无匹配 → 改用 GitHub' }
  }
  return { repos: [], source: null, note: '' }
}

/**
 * Run one gated search. Returns a JSON-safe result object (never throws);
 * `renderAgentResult` turns it into the conversation text.
 */
export async function runAgentSearch(args, opts = {}) {
  const config = opts.config ?? (await loadConfig())
  if (config.agentTool?.enabled !== true) {
    return {
      enabled: false,
      message: 'dsh-find-projects 的同类搜索工具当前在设置中被关闭（设置 → dsh-find-projects → Agent 工具）。开启后无需重启即可再次调用。',
    }
  }
  const path = typeof args?.path === 'string' ? args.path.trim() : ''
  const keywords = parseAgentKeywords(args?.keywords)
  if (!path && !keywords.length) {
    return {
      enabled: true,
      error: 'bad-path',
      message: '缺少 path 或 keywords：传项目目录的绝对路径（例如 D:/works/my-app），或传 keywords 做纯关键词搜索（例如 "terminal tui"）。',
    }
  }
  if (!path) return keywordsSearch(args, opts, config)
  const analyze = opts.analyze ?? analyzeProject
  const limit = normalizeAgentLimit(args?.limit)
  // m07607: the comparison is the point of the tool now, so evidence is
  // collected by default; `evidence: false` still gives the plain list and
  // saves the extra 2 requests per candidate.
  // m09636: without a token the default flips to OFF — the anonymous 10/min
  // budget cannot afford 9 requests per call (Nagi-ovo's tracker documents
  // exactly this 403 spiral). Explicit true/false always wins.
  const hasToken = typeof config.token === 'string' && config.token.trim() !== ''
  const wantEvidence = args?.evidence === true ? true : args?.evidence === false ? false : hasToken
  // m09862: classify the project BEFORE searching, because the category picks
  // the data source. A dsh plugin is answered by the DSH catalog, an app by the
  // npm registry, a skill (and anything unrecognised) by GitHub. The read is
  // repeated inside analyzeProject, but it is two file reads — cheaper than
  // sending a dsh-plugin query to GitHub and wading through namesakes.
  const intent = await readIntentSafe(path, opts)
  const classification = classifyProject(path, intent)
  const sources = planSources(classification.category)
  // m08472-2: the per-turn auto trigger would otherwise re-spend the whole
  // GitHub budget on every message. Same cache as the route path (10 min TTL,
  // config snapshot in the key), plus the search shape (keywords/limit/evidence).
  const cache = opts.cache ?? null
  const cacheKey = `agent:${path}`
  const cacheSignature = { keywords, limit, evidence: wantEvidence, config }
  if (cache) {
    const hit = cache.get(cacheKey, cacheSignature)
    if (hit) return hit
  }
  try {
    const own = sources[0] === 'github' ? null : await searchOwnSource(classification.category, intent, { keywords, limit, config, opts })
    if (own && own.source && own.repos.length) {
      // m09862: the category's own source answered — GitHub is never called, so
      // there is nothing to collect README/issue evidence from (catalog and npm
      // entries carry no repo materials). The brief says so explicitly.
      const repos = dropSelfRepos(own.repos.map((r) => ({
        full_name: r.full_name ?? null,
        html_url: r.html_url ?? null,
        description: typeof r.description === 'string' ? r.description : null,
        stargazers_count: r.stargazers_count ?? 0,
        language: r.language ?? null,
        relevance: r.relevance ?? 0,
        updated_at: typeof r.updated_at === 'string' ? r.updated_at.slice(0, 10) : null,
        topics: Array.isArray(r.topics) ? r.topics.slice(0, 5) : [],
        source: r.source ?? own.source,
        install: typeof r.install === 'string' ? r.install : null,
        downloads: typeof r.downloads === 'number' ? r.downloads : null,
      })), intent.remote ?? null)
      const result = {
        enabled: true,
        category: classification.category,
        categoryConfidence: classification.confidence,
        categoryReasons: classification.reasons,
        source: own.source,
        sourceNote: own.note,
        sourcesTried: [own.source],
        project: {
          name: intent.name ?? null,
          language: intent.language ?? null,
          path,
          detectedPath: intent.detectedPath ?? null,
          description: intent.description ?? null,
          keywords: Array.isArray(intent.keywords) ? intent.keywords : [],
          deps: Array.isArray(intent.deps) ? intent.deps : [],
          remote: intent.remote ?? null,
        },
        querySource: keywords.length ? 'agent-keywords' : 'heuristic',
        poolSize: own.repos.length,
        returned: repos.length,
        repos,
        evidence: [],
        evidenceNote: '该数据源不提供 README/issue，报告请基于候选的用途、安装方式与下载量对比。',
      }
      if (cache) cache.set(cacheKey, cacheSignature, result)
      return result
    }

    const out = await analyze(path, {
      config: { ...config, limit },
      keywordOverride: keywords.length ? keywords : undefined,
      deps: opts.deps,
    })
    // m07607: the caller's own repo is always its own best match — drop it so
    // every row in the brief is a genuine comparison partner.
    const ownRemote = out.projectRemote ?? null
    const repos = dropSelfRepos((Array.isArray(out.repos) ? out.repos : []).map((r) => ({
      full_name: r.full_name ?? null,
      html_url: r.html_url ?? null,
      description: typeof r.description === 'string' ? r.description : null,
      stargazers_count: r.stargazers_count ?? 0,
      language: r.language ?? null,
      relevance: r.relevance ?? 0,
      updated_at: typeof r.updated_at === 'string' ? r.updated_at.slice(0, 10) : null,
      topics: Array.isArray(r.topics) ? r.topics.slice(0, 5) : [],
      source: 'github',
      install: null,
      downloads: null,
    })), ownRemote)
    const evidence = wantEvidence ? await collectEvidence(repos, config, opts) : []
    const result = {
      enabled: true,
      category: classification.category,
      categoryConfidence: classification.confidence,
      categoryReasons: classification.reasons,
      source: 'github',
      sourceNote: own?.note ?? '',
      sourcesTried: own ? [own.source ?? sources[0], 'github'] : ['github'],
      project: {
        name: out.projectName ?? null,
        language: out.projectLanguage ?? null,
        path,
        detectedPath: out.detectedPath ?? null,
        description: out.projectDescription ?? null,
        keywords: Array.isArray(out.projectKeywords) ? out.projectKeywords : [],
        deps: Array.isArray(out.projectDeps) ? out.projectDeps : [],
        remote: out.projectRemote ?? null,
      },
      querySource: keywords.length ? 'agent-keywords' : 'heuristic',
      poolSize: out.totalPool ?? 0,
      returned: repos.length,
      repos,
      evidence,
      evidenceNote: null,
    }
    if (cache) cache.set(cacheKey, cacheSignature, result)
    return result
  } catch (e) {
    if (e && typeof e.code === 'string') {
      const messages = {
        'no-project': `目录不存在或不可读：${path}`,
        'no-metadata': `未在目录中找到项目元数据（package.json / README / git remote）：${path}`,
      }
      return { enabled: true, error: e.code, message: messages[e.code] ?? `分析项目失败：${e.message}` }
    }
    if (e && e.status === 'tls') {
      return { enabled: true, error: 'tls', message: 'HTTPS 证书校验失败（网络有 HTTPS 拦截）。可在设置里开启「跳过 HTTPS 证书校验」。' }
    }
    if (e && typeof e.status === 'number') {
      if (e.status === 403) {
        return { enabled: true, error: 'rate-limit', message: 'GitHub 搜索已限流（匿名 10 次/分钟）。稍后再试，或在设置里配置 token（30 次/分钟）。' }
      }
      if (e.status === 401) {
        return { enabled: true, error: 'auth', message: 'GitHub token 无效或已过期，请到设置页检查。' }
      }
      if (e.status === 0) {
        return { enabled: true, error: 'network', message: '网络错误，请检查网络或代理设置。' }
      }
    }
    return { enabled: true, error: 'internal', message: `搜索失败：${e?.message ?? String(e)}` }
  }
}

/**
 * m11231: pure keyword search — no local project anchor. The agent passes
 * `keywords` instead of `path` when the user asks to find projects by topic in
 * conversation ("帮我找几个终端复用类的开源项目"). The pipeline mirrors
 * analyzeProject's GitHub branch: keyword-group queries → dedupe → spam/
 * filter → rank against a pseudo-intent → sort → trim → summarize, then the
 * same error mapping and the same cache (different key namespace).
 */
async function keywordsSearch(args, opts, config) {
  const keywords = parseAgentKeywords(args?.keywords)
  const limit = normalizeAgentLimit(args?.limit)
  // m11655: GitHub 搜索对中文短语的召回很差（分词不同、描述多为英文）。
  // 检测到中文就带着一条降级提示往下走，而不是让模型对着空结果瞎猜。
  const cjkKeywords = keywords.filter((k) => isCjkToken(k))
  const hasToken = typeof config.token === 'string' && config.token.trim() !== ''
  const wantEvidence = args?.evidence === true ? true : args?.evidence === false ? false : hasToken
  const cache = opts.cache ?? null
  const cacheKey = `agent:keywords:${keywords.join('+')}`
  const cacheSignature = { limit, evidence: wantEvidence, config }
  if (cache) {
    const hit = cache.get(cacheKey, cacheSignature)
    if (hit) return hit
  }
  // A pseudo intent keeps the whole scoring/query pipeline usable with zero
  // changes: extractKeywords reads only keywords (name/description are null),
  // and buildSearchQueries skips the two name-based queries for the same reason.
  const pseudoIntent = { name: null, description: null, keywords, language: null, deps: [], remote: null }
  const searchOpts = { token: config.token ?? null, proxy: config.proxy ?? null, tlsAllowUnauthorized: config.tlsAllowUnauthorized === true }
  try {
    const queries = (opts.buildSearchQueries ?? buildSearchQueries)(pseudoIntent, { keywords })
    if (!Array.isArray(queries) || queries.length === 0) {
      return { enabled: true, error: 'bad-keywords', message: '没有从 keywords 提炼出有效搜索词，请换一批更具体的词（功能名、服务名、中英文都试试）。' }
    }
    const deps = { searchRepositories: opts.searchRepositories ?? searchRepositories }
    let raw
    try {
      raw = await searchAll(deps, queries, searchOpts)
    } catch (e) {
      if (e instanceof GithubError && e.status === 401 && searchOpts.token) {
        // bad token → one full anonymous retry round (same as analyzeProject)
        raw = await searchAll(deps, queries, { ...searchOpts, token: null })
      } else {
        throw e
      }
    }

    const seen = new Set()
    const merged = []
    for (const r of raw) {
      const key = r.full_name
      if (key && !seen.has(key)) {
        seen.add(key)
        merged.push(r)
      }
    }
    const spamFree = filterSpamRepos(merged, keywords)
    const filtered = applyFilters(spamFree, config.filters)
    // rankRepos runs its own extractKeywords(pseudoIntent) — the agent's terms
    // are the keyword pool; language is null so that score simply never fires.
    const ranked = rankRepos(pseudoIntent, filtered, limit, config.scoring?.weights)
    const sorted = sortRepos(ranked, config.sort)
    const repos = (sorted ?? []).slice(0, limit).map((r) => {
      r.summary = summarizeRepo(r)
      r.summarySource = 'heuristic'
      return {
        full_name: r.full_name ?? null,
        html_url: r.html_url ?? null,
        description: typeof r.description === 'string' ? r.description : null,
        stargazers_count: r.stargazers_count ?? 0,
        language: r.language ?? null,
        relevance: r.relevance ?? 0,
        updated_at: typeof r.updated_at === 'string' ? r.updated_at.slice(0, 10) : null,
        topics: Array.isArray(r.topics) ? r.topics.slice(0, 5) : [],
        summary: r.summary,
        summarySource: r.summarySource,
        source: 'github',
        install: null,
        downloads: null,
      }
    })
    const result = {
      enabled: true,
      mode: 'keywords',
      category: null,
      categoryConfidence: null,
      categoryReasons: [],
      source: 'github',
      sourceNote: '',
      sourcesTried: ['github'],
      project: {
        name: null,
        language: null,
        path: null,
        detectedPath: null,
        description: null,
        keywords,
        deps: [],
        remote: null,
      },
      querySource: 'agent-keywords',
      poolSize: filtered.length,
      returned: repos.length,
      // m11655: honest fallback hint — the caller can retry in English
      queryHint: cjkKeywords.length
        ? `检索词含中文（${cjkKeywords.join('、')}）：GitHub 对中文短语召回较弱，建议补英文术语重试（如「终端复用」→ terminal multiplexer）。`
        : null,
      repos,
      evidence: wantEvidence ? await collectEvidence(repos, config, opts) : [],
      evidenceNote: null,
    }
    if (cache) cache.set(cacheKey, cacheSignature, result)
    return result
  } catch (e) {
    if (e && e.status === 'tls') {
      return { enabled: true, error: 'tls', message: 'HTTPS 证书校验失败（网络有 HTTPS 拦截）。可在设置里开启「跳过 HTTPS 证书校验」。' }
    }
    if (e && typeof e.status === 'number') {
      if (e.status === 403) {
        return { enabled: true, error: 'rate-limit', message: 'GitHub 搜索已限流（匿名 10 次/分钟）。稍后再试，或在设置里配置 token（30 次/分钟）。' }
      }
      if (e.status === 401) {
        return { enabled: true, error: 'auth', message: 'GitHub token 无效或已过期，请到设置页检查。' }
      }
      if (e.status === 0) {
        return { enabled: true, error: 'network', message: '网络错误，请检查网络或代理设置。' }
      }
    }
    return { enabled: true, error: 'internal', message: `搜索失败：${e?.message ?? String(e)}` }
  }
}

/**
 * m07607: the output is a comparison brief, not a bare list. It carries the
 * current project's profile, the ranked candidates, and README/issue evidence
 * for the leaders, then tells the agent exactly which four sections to write.
 */
const CATEGORY_LABELS = Object.freeze({
  'dsh-plugin': 'dsh 插件',
  skill: 'skill',
  app: '应用',
  unknown: '未归类',
})

const SOURCE_LABELS = Object.freeze({
  catalog: 'DSH 插件目录',
  npm: 'npm registry',
  github: 'GitHub 搜索',
})

// m09862: state the classification and which source answered, so a reader can
// tell a catalog hit from a GitHub hit — and see WHY the category was chosen.
function sourceLine(value) {
  const label = CATEGORY_LABELS[value.category] ?? '未归类'
  const reason = Array.isArray(value.categoryReasons) && value.categoryReasons.length
    ? `（依据：${value.categoryReasons.join('；')}）`
    : '（没有识别到 dsh 插件 / skill / 应用的标记，按普通项目处理）'
  const source = SOURCE_LABELS[value.source] ?? value.source ?? 'GitHub 搜索'
  const tried = Array.isArray(value.sourcesTried) && value.sourcesTried.length > 1
    ? `；依次尝试：${value.sourcesTried.map((s) => SOURCE_LABELS[s] ?? s).join(' → ')}`
    : ''
  const note = value.sourceNote ? `；${value.sourceNote}` : ''
  return `分类：${label}${reason} · 数据源：${source}${tried}${note}`
}

function repoLine(r, i) {
  const tags = []
  if (r.source === 'catalog') tags.push('插件目录')
  if (r.source === 'npm') tags.push('npm')
  if (typeof r.downloads === 'number') tags.push(`${r.downloads}/月下载`)
  const suffix = tags.length ? ` · ${tags.join(' · ')}` : ''
  // m11655: never render a missing stat as 0 — a null star count is unknown,
  // not "zero stars"; the same honesty rule applies to relevance.
  const stars = typeof r.stargazers_count === 'number' ? `★${r.stargazers_count}` : '★未知'
  const relevance = typeof r.relevance === 'number' ? `相关度 ${r.relevance}` : '相关度 未知'
  return `${i + 1}. ${r.full_name ?? '(未命名)'}  ${stars} · ${relevance}${r.language ? ` · ${r.language}` : ''}${r.updated_at ? ` · 更新 ${r.updated_at}` : ''}${suffix}`
}

export function renderAgentResultBody(value) {
  if (!value || typeof value !== 'object') return '工具返回为空。'
  if (value.enabled === false) return String(value.message ?? '该工具在设置中被关闭。')
  if (value.error) return `搜索未完成（${value.error}）：${value.message ?? ''}`
  const repos = Array.isArray(value.repos) ? value.repos : []
  const project = value.project ?? {}
  const evidence = Array.isArray(value.evidence) ? value.evidence : []
  // m11231: keyword mode has no local project to compare against — the brief
  // switches to a survey template instead of the side-by-side comparison.
  const isKeywords = value.mode === 'keywords'
  const header = isKeywords
    ? `关键词「${(Array.isArray(project.keywords) && project.keywords.length ? project.keywords : ['(空)']).join(' ')}」的 GitHub 搜索结果`
    : `与「${project.name ?? project.path ?? '当前项目'}」${project.language ? `（${project.language}）` : ''}同类的项目`
  const modeLine = isKeywords ? '搜索模式：纯关键词（无本地项目锚定） · 数据源：GitHub 搜索' : sourceLine(value)
  if (repos.length === 0) {
    const hint = typeof value.queryHint === 'string' && value.queryHint ? [value.queryHint, ''] : []
    return [
      modeLine,
      '',
      `${header}：没有找到结果（候选池 ${value.poolSize ?? 0} 条）。`,
      '',
      ...hint,
      '换一批搜索词再试一次通常比放弃更有用：',
      '- 换说法或同义词（如 deploy → deployment / ci-cd）',
      '- 中英文都试试，或补上该功能背后的具体服务名',
      '- 用更上位的词（如 "terminal emulator" 而不是一长串限定词）',
    ].join('\n')
  }

  const profile = []
  if (project.description) profile.push(`- 描述：${project.description}`)
  if (Array.isArray(project.keywords) && project.keywords.length) {
    profile.push(`- 关键词：${project.keywords.join(' / ')}`)
  }
  if (Array.isArray(project.deps) && project.deps.length) {
    profile.push(`- 主要依赖：${project.deps.join(' / ')}`)
  }
  if (project.remote) profile.push(`- 仓库：${project.remote}`)
  if (project.detectedPath) profile.push(`- 实际识别的项目目录：${project.detectedPath}`)

  const lines = [
    `${header}（候选池 ${value.poolSize ?? 0} 条，返回 ${repos.length} 条）`,
    modeLine,
    '',
  ]
  if (typeof value.queryHint === 'string' && value.queryHint) {
    lines.push(`⚠️ ${value.queryHint}`, '')
  }
  if (!isKeywords) {
    lines.push(
      '【本项目】',
      ...(profile.length ? profile : ['- （元数据有限：只有目录与语言，结论请以代码为准）']),
      '',
    )
  }
  lines.push('【候选项目】')
  repos.forEach((r, i) => {
    lines.push(repoLine(r, i))
    if (r.description) lines.push(`   ${r.description}`)
    if (Array.isArray(r.topics) && r.topics.length) lines.push(`   topics：${r.topics.join(' / ')}`)
    if (r.install) lines.push(`   安装/使用：${r.install}`)
    if (r.html_url) lines.push(`   ${r.html_url}`)
  })

  if (evidence.length) {
    lines.push('')
    lines.push('【候选的 README 摘要与高频 issue】（对比与踩坑预警的主要依据；内容为抓取时的快照，可能落后于仓库最新状态）')
    evidence.forEach((e, i) => {
      lines.push(`${i + 1}. ${e.full_name}`)
      if (e.readme_excerpt) {
        const flat = String(e.readme_excerpt).replace(/\s+/g, ' ').trim()
        lines.push(`   README：${flat.length > README_RENDER_CHARS ? `${flat.slice(0, README_RENDER_CHARS)}…` : flat}`)
      } else {
        lines.push('   README：（取不到，只有元数据）')
      }
      if (Array.isArray(e.top_issues) && e.top_issues.length) {
        lines.push(`   高频 issue：${e.top_issues.map((x) => `${x.title}（${x.comments} 评论）`).join('；')}`)
      }
      if (Array.isArray(e.dependencies) && e.dependencies.length) {
        const head = e.dependencies.slice(0, 10).join(' / ')
        const more = e.dependencies.length > 10 ? ` 等 ${e.dependencies.length} 个` : ''
        lines.push(`   依赖：${head}${more}`)
      }
      if (Array.isArray(e.top_level) && e.top_level.length) {
        lines.push(`   顶层目录：${e.top_level.join(' / ')}`)
      }
    })
  } else if (value.evidenceNote) {
    lines.push('')
    lines.push(`【材料说明】${value.evidenceNote}`)
  }

  lines.push('')
  lines.push(isKeywords
    ? '【请据此输出】对上面的候选做一次横向调研，用中文固定四节：'
    : '【请据此输出】把候选与本项目逐条对比，用中文固定四节：')
  lines.push(isKeywords ? '## 功能概览（每个项目是做什么的）' : '## 功能差距（它们有而我缺的）')
  lines.push(isKeywords ? '## 活跃度与风险（维护状态、issue 热点反映的常见问题）' : '## 踩坑预警（它们的高频 issue 反映的常见问题）')
  lines.push(isKeywords ? '## 架构亮点（值得参考的设计与实现）' : '## 架构借鉴（值得参考的设计与实现）')
  lines.push(isKeywords ? '## 选型建议（哪几个值得深入看，为什么；结论先行）' : '## 改进建议（按对我的项目的价值排序，具体可执行）')
  lines.push('每条先给结论再给依据（引用 full_name / issue 标题）；证据不足的地方明说，不要编造。')
  lines.push('')
  lines.push(value.source === 'github'
    ? '说明：搜索 1-5 次；配置 token 时默认附带前 2 个候选的材料（README + issue 各 1 次请求；有 token 时再各加依赖清单与顶层目录 2 次请求），匿名（无 token）时默认只要列表，可用 evidence: true/false 显式覆盖。限流：匿名 10 次/分钟，token 30 次/分钟。'
    : '说明：本次由分类对应的数据源直接作答，没有消耗 GitHub 搜索配额。')
  // m11655: byte cap. The cut order is cheapest-signal-first — issues and
  // candidate meta go before the project profile or the output template, so a
  // trimmed brief still tells the model what to write. The cut is always
  // disclosed; nothing is silently dropped.
  const full = lines.join('\n')
  if (full.length <= RENDER_MAX_CHARS) return full
  const cuts = []
  let trimmed = lines.slice()
  // 1) drop issue lines (README summary still carries the pain-point signal)
  const noIssues = trimmed.filter((l) => !l.startsWith('   高频 issue：'))
  if (noIssues.join('\n').length < full.length) {
    trimmed = noIssues
    cuts.push('已略去高频 issue 明细')
    if (trimmed.join('\n').length <= RENDER_MAX_CHARS) return withCutNote(trimmed, cuts)
  }
  // 2) shorten README excerpts to 300 chars
  const shortReadme = trimmed.map((l) => {
    if (!l.startsWith('   README：')) return l
    const body = l.slice('   README：'.length)
    return `   README：${body.length > 300 ? `${body.slice(0, 300)}…` : body}`
  })
  trimmed = shortReadme
  cuts.push('README 摘要截到 300 字')
  if (trimmed.join('\n').length <= RENDER_MAX_CHARS) return withCutNote(trimmed, cuts)
  // 3) drop candidate descriptions/topics/url lines (keep one line per repo)
  const noDetail = trimmed.filter((l) => !(l.startsWith('   topics：') || l.startsWith('   安装/使用：') || l.startsWith('   http')))
  if (noDetail.length < trimmed.length) {
    trimmed = noDetail
    cuts.push('已略去候选 topics / 安装方式 / 链接行')
  }
  if (trimmed.join('\n').length <= RENDER_MAX_CHARS) return withCutNote(trimmed, cuts)
  // 4) last resort: shorten the remaining bulk (candidate descriptions) while
  //    keeping structure — the profile, the candidate rows and the template
  //    always survive, so a trimmed brief is still actionable.
  const keep = (l) => /^(【|## |分类：|与「|- |\d+\. |说明：|每条先给结论)/.test(l)
  const squeezed = trimmed.map((l) => (keep(l) || l.trim().length <= 120 ? l : `   ${l.trim().slice(0, 120)}…`))
  if (squeezed.join('\n').length < trimmed.join('\n').length) {
    trimmed = squeezed
    cuts.push('长行截到 120 字')
  }
  return withCutNote(trimmed, cuts)
}

/** m11655: a trimmed brief says so — the model must not read a cut as "no data". */
function withCutNote(lines, cuts) {
  const out = lines.slice()
  out.push('')
  out.push(`说明：本次输出超出 ${RENDER_MAX_CHARS} 字符上限，已做裁剪（${cuts.join('；')}）。需要完整材料时，可缩小 limit 或单独查看仓库。`)
  return out.join('\n')
}

/**
 * m09636: every tool output is fenced between heavy separator lines so the
 * find-projects brief is visually distinct from the surrounding conversation.
 */
export function renderAgentResult(value) {
  const body = renderAgentResultBody(value)
  return `━━━━━━━━━━ 找项目 · find_similar_repos ━━━━━━━━━━\n${body}\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`
}

/**
 * Build the registry-ready tool definition. `defineTool` comes from
 * @deepseek-ai/dsh-tools (host peer, injected by index.js) so tests can pass
 * a capture stub instead.
 */
export function defineAgentTool({ defineTool: define, runSearch = runAgentSearch, render = renderAgentResult } = {}) {
  if (typeof define !== 'function') {
    throw new Error('defineAgentTool requires defineTool from @deepseek-ai/dsh-tools')
  }
  return define({
    name: AGENT_TOOL_NAME,
    description:
      'Find GitHub repositories similar to a LOCAL project directory (dsh-find-project host plugin). ' +
      'The project is first classified into dsh-plugin / skill / app / unknown, and the category picks the data source: ' +
      'dsh plugins and skills are answered by the DSH plugin catalog, apps by the npm registry (monthly downloads), and ' +
      'unclassified projects go to GitHub search. A category source that yields nothing falls back to GitHub. ' +
      'The GitHub path searches with heuristic query terms extracted from the project metadata (package.json / git remote / README), ' +
      'filters keyword-stuffed spam repos, and ranks by relevance (language match + keyword hits + freshness + stars). ' +
      'Use it when the user asks for similar, alternative, or competing open-source projects, references, or prior art ' +
      'for the project in the current working directory, or asks how their project compares to others and what to improve. ' +
      'Without `path`, the tool runs a PURE KEYWORD search (`keywords` required) — use it when the user asks to find ' +
      'projects by topic in conversation with no local project involved (e.g. "帮我找几个终端复用类的开源项目"); ' +
      'the brief then switches to a survey template (功能概览 / 活跃度与风险 / 架构亮点 / 选型建议) instead of the ' +
      'side-by-side comparison. ' +
      'The output is a comparison brief: it carries the local project profile, the ranked candidates, and README + top-issue ' +
      'evidence for the leading candidates, plus an explicit four-section report template ' +
      '(功能差距 / 踩坑预警 / 架构借鉴 / 改进建议) that you should fill in for the user in Chinese. ' +
      'The tool is gated by a setting and OFF by default: when disabled it returns a short notice asking the user to ' +
      'enable it in Settings → dsh-find-projects → Agent tool. ' +
      'When the setting is enabled, this plugin also injects a reminder at the start of each turn asking you to call ' +
      'this tool for the current project — call it then, unless the turn is clearly unrelated. ' +
      'Pass precise terms in `keywords` when you know better search words than the project metadata suggests ' +
      '(a domain name, Chinese terms, a product name behind the feature). ' +
      'Each call performs 1-5 GitHub search requests plus, when evidence is on, 2 material requests for each of the top 2 candidates ' +
      '(anonymous rate limit 10/min; with a token 30/min) — avoid speculative repeated calls. ' +
      'Evidence defaults on when a GitHub token is configured and off when anonymous; pass `evidence: true/false` to override. ' +
      'Returns up to 20 results (default 8) with stars, relevance, and repo URLs.',
    parameters: {
      path: {
        type: 'string',
        required: false,
        description: 'Absolute path of the local project directory to analyze. Required unless `keywords` is provided (e.g. D:/works/my-app).',
      },
      keywords: {
        type: 'string',
        description: 'Space/comma-separated search terms. Without `path` this IS the search (pure keyword mode, required); with `path` it overrides heuristic extraction (e.g. "terminal 终端 tui").',
      },
      limit: {
        type: 'number',
        description: `Max results to return (default ${AGENT_TOOL_DEFAULT_LIMIT}, max ${AGENT_TOOL_MAX_LIMIT}).`,
      },
      evidence: {
        type: 'boolean',
        description: 'Pull README + top issues for the leading candidates so you can compare them against the local project. Default: on when a GitHub token is configured, off when anonymous (a full evidence call uses 9 of the anonymous 10/min budget). Pass true/false to override.',
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: render(value) }],
    },
    execute: async (args) => runSearch({ path: args?.path, keywords: args?.keywords, limit: args?.limit, evidence: args?.evidence }),
    // m11046: the harness DOES enforce this one — a cold catalog download
    // (~40s measured) blew the old 30s budget on every TTL expiry and killed
    // the refresh before it could write the cache, bricking the catalog route.
    // 120s fits the worst legitimate cold start (20s metadata + 90s download).
    timeoutMs: 120_000,
  })
}
