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
import { analyzeProject } from './analyze.js'
import { fetchRepoIssues, fetchRepoReadme } from './github.js'
import { sanitizeText } from './query.js'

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
  const fetchOpts = {
    token: config.token,
    proxy: config.proxy,
    tlsAllowUnauthorized: config.tlsAllowUnauthorized === true,
  }
  return await Promise.all(
    top.map(async (r) => {
      const [readme, issues] = await Promise.all([
        Promise.resolve()
          .then(() => fetchReadme(r.full_name, fetchOpts))
          .catch(() => null),
        Promise.resolve()
          .then(() => fetchIssues(r.full_name, fetchOpts))
          .catch(() => null),
      ])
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
  if (!path) {
    return {
      enabled: true,
      error: 'bad-path',
      message: '缺少 path 参数：请传项目目录的绝对路径（例如 D:\\works\\my-app）。',
    }
  }
  const keywords = parseAgentKeywords(args?.keywords)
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
    })), ownRemote)
    const evidence = wantEvidence ? await collectEvidence(repos, config, opts) : []
    const result = {
      enabled: true,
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
 * m07607: the output is a comparison brief, not a bare list. It carries the
 * current project's profile, the ranked candidates, and README/issue evidence
 * for the leaders, then tells the agent exactly which four sections to write.
 */
function renderAgentResultBody(value) {
  if (!value || typeof value !== 'object') return '工具返回为空。'
  if (value.enabled === false) return String(value.message ?? '该工具在设置中被关闭。')
  if (value.error) return `搜索未完成（${value.error}）：${value.message ?? ''}`
  const repos = Array.isArray(value.repos) ? value.repos : []
  const project = value.project ?? {}
  const evidence = Array.isArray(value.evidence) ? value.evidence : []
  const header = `与「${project.name ?? project.path ?? '当前项目'}」${project.language ? `（${project.language}）` : ''}同类的 GitHub 项目`
  if (repos.length === 0) {
    return [
      `${header}：没有找到结果（候选池 ${value.poolSize ?? 0} 条）。`,
      '',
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
    `${header}（候选池 ${value.poolSize ?? 0} 条，返回 ${repos.length} 条；搜索词来源：${value.querySource === 'agent-keywords' ? 'agent 提供的关键词' : '启发式提取'}）`,
    '',
    '【本项目】',
    ...(profile.length ? profile : ['- （元数据有限：只有目录与语言，结论请以代码为准）']),
    '',
    '【同类候选】',
  ]
  repos.forEach((r, i) => {
    lines.push(`${i + 1}. ${r.full_name}  ★${r.stargazers_count} · 相关度 ${r.relevance}${r.language ? ` · ${r.language}` : ''}${r.updated_at ? ` · 更新 ${r.updated_at}` : ''}`)
    if (r.description) lines.push(`   ${r.description}`)
    if (Array.isArray(r.topics) && r.topics.length) lines.push(`   topics：${r.topics.join(' / ')}`)
    if (r.html_url) lines.push(`   ${r.html_url}`)
  })

  if (evidence.length) {
    lines.push('')
    lines.push('【候选的 README 摘要与高频 issue】（对比与踩坑预警的主要依据）')
    evidence.forEach((e, i) => {
      lines.push(`${i + 1}. ${e.full_name}`)
      if (e.readme_excerpt) {
        const flat = String(e.readme_excerpt).replace(/\s+/g, ' ').trim()
        lines.push(`   README：${flat.length > 700 ? `${flat.slice(0, 700)}…` : flat}`)
      } else {
        lines.push('   README：（取不到，只有元数据）')
      }
      if (Array.isArray(e.top_issues) && e.top_issues.length) {
        lines.push(`   高频 issue：${e.top_issues.map((x) => `${x.title}（${x.comments} 评论）`).join('；')}`)
      }
    })
  }

  lines.push('')
  lines.push('【请据此输出】把候选与本项目逐条对比，用中文固定四节：')
  lines.push('## 功能差距（它们有而我缺的）')
  lines.push('## 踩坑预警（它们的高频 issue 反映的常见问题）')
  lines.push('## 架构借鉴（值得参考的设计与实现）')
  lines.push('## 改进建议（按对我的项目的价值排序，具体可执行）')
  lines.push('每条先给结论再给依据（引用 full_name / issue 标题）；证据不足的地方明说，不要编造。')
  lines.push('')
  lines.push('说明：搜索 1-5 次；配置 token 时默认附带前 2 个候选的材料（各 2 次请求），匿名（无 token）时默认只要列表，可用 evidence: true/false 显式覆盖。限流：匿名 10 次/分钟，token 30 次/分钟。')
  return lines.join('\n')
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
      'Searches GitHub with heuristic query terms extracted from the project metadata (package.json / git remote / README), ' +
      'filters keyword-stuffed spam repos, and ranks by relevance (language match + keyword hits + freshness + stars). ' +
      'Use it when the user asks for similar, alternative, or competing open-source projects, references, or prior art ' +
      'for the project in the current working directory, or asks how their project compares to others and what to improve. ' +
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
        required: true,
        description: 'Absolute path of the local project directory to analyze (e.g. D:\\works\\my-app).',
      },
      keywords: {
        type: 'string',
        description: 'Optional comma/space-separated search terms that override heuristic extraction (e.g. "terminal 终端 tui"). More precise terms improve the search; omit when unsure.',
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
    // Declarative only (the harness does not enforce it without a timeout
    // policy): sits above the real budget — a full 5-query search over the
    // public API settles well inside 30s on a working network.
    timeoutMs: 30_000,
  })
}
