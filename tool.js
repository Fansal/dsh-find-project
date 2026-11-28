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
import { analyzeProject, ProjectError } from './analyze.js'
import { GithubError } from './github.js'
import { sanitizeText } from './query.js'

export const AGENT_TOOL_NAME = 'find_similar_repos'
// Conversation display budget: 8 items is readable in a chat turn; the panel
// (limit 10-50 + load-more) remains the place for deep dives.
export const AGENT_TOOL_DEFAULT_LIMIT = 8
export const AGENT_TOOL_MAX_LIMIT = 20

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
 * Run one gated search. Returns a JSON-safe result object (never throws);
 * `renderAgentResult` turns it into the conversation text.
 */
export async function runAgentSearch(args, opts = {}) {
  const config = opts.config ?? (await loadConfig())
  if (config.agentTool?.enabled !== true) {
    return {
      enabled: false,
      message: 'dsh-find-project 的同类搜索工具当前在设置中被关闭（设置 → dsh-find-project → Agent 工具）。开启后无需重启即可再次调用。',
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
  try {
    const out = await analyze(path, {
      config: { ...config, limit: normalizeAgentLimit(args?.limit) },
      keywordOverride: keywords.length ? keywords : undefined,
      deps: opts.deps,
    })
    const repos = (Array.isArray(out.repos) ? out.repos : []).map((r) => ({
      full_name: r.full_name ?? null,
      html_url: r.html_url ?? null,
      description: typeof r.description === 'string' ? r.description : null,
      stargazers_count: r.stargazers_count ?? 0,
      language: r.language ?? null,
      relevance: r.relevance ?? 0,
      updated_at: typeof r.updated_at === 'string' ? r.updated_at.slice(0, 10) : null,
      topics: Array.isArray(r.topics) ? r.topics.slice(0, 5) : [],
    }))
    return {
      enabled: true,
      project: {
        name: out.projectName ?? null,
        language: out.projectLanguage ?? null,
        path,
        detectedPath: out.detectedPath ?? null,
      },
      querySource: keywords.length ? 'agent-keywords' : 'heuristic',
      poolSize: out.totalPool ?? 0,
      returned: repos.length,
      repos,
    }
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

/** Render one result object into text the agent can quote straight back. */
export function renderAgentResult(value) {
  if (!value || typeof value !== 'object') return '工具返回为空。'
  if (value.enabled === false) return String(value.message ?? '该工具在设置中被关闭。')
  if (value.error) return `搜索未完成（${value.error}）：${value.message ?? ''}`
  const repos = Array.isArray(value.repos) ? value.repos : []
  const project = value.project ?? {}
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
  const lines = [
    `${header}（候选池 ${value.poolSize ?? 0} 条，返回 ${repos.length} 条；搜索词来源：${value.querySource === 'agent-keywords' ? 'agent 提供的关键词' : '启发式提取'}）：`,
  ]
  repos.forEach((r, i) => {
    lines.push('')
    lines.push(`${i + 1}. ${r.full_name}  ★${r.stargazers_count} · 相关度 ${r.relevance}${r.language ? ` · ${r.language}` : ''}${r.updated_at ? ` · 更新 ${r.updated_at}` : ''}`)
    if (r.description) lines.push(`   ${r.description}`)
    if (r.html_url) lines.push(`   ${r.html_url}`)
  })
  lines.push('')
  lines.push('说明：每次调用发起 1-5 次 GitHub 搜索（匿名限流 10 次/分钟，配置 token 后 30 次/分钟）。需要完整列表或对比报告时，可在面板端 dsh-find-project 打开。')
  return lines.join('\n')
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
      'for the project in the current working directory. ' +
      'The tool is gated by a setting and OFF by default: when disabled it returns a short notice asking the user to ' +
      'enable it in Settings → dsh-find-project → Agent tool. ' +
      'Pass precise terms in `keywords` when you know better search words than the project metadata suggests ' +
      '(a domain name, Chinese terms, a product name behind the feature). ' +
      'Each call performs 1-5 GitHub search requests (anonymous rate limit 10/min; with a token 30/min) — avoid speculative repeated calls. ' +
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
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: render(value) }],
    },
    execute: async (args) => runSearch({ path: args?.path, keywords: args?.keywords, limit: args?.limit }),
    // Declarative only (the harness does not enforce it without a timeout
    // policy): sits above the real budget — a full 5-query search over the
    // public API settles well inside 30s on a working network.
    timeoutMs: 30_000,
  })
}
