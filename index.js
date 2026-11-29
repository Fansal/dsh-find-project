import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { registerAnalyzeRoute } from './route.js'
import { loadConfig, saveConfig } from './config.js'
import { analyzeProject } from './analyze.js'
import { runCompare } from './compare.js'
import { sessionModelSummaries, sessionModelQueries, sessionModelCompare } from './llm.js'
import { createResultCache } from './cache.js'
import { defineAgentTool, runAgentSearch } from './tool.js'
import { registerAutoTrigger } from './auto.js'

export const name = 'dsh-find-project'
export const inject = ['webServer', 'tools']

const nodeRequire = createRequire(import.meta.url)
const hereDir = dirname(fileURLToPath(import.meta.url))

/**
 * m07114: resolve @deepseek-ai/dsh-tools (a host-provided peer, absent from
 * the profile's node_modules). Three strategies, best first:
 *   1. standard resolution — works when the host loader resolves plugin
 *      modules against the app root, or pnpm auto-installed the peer;
 *   2. the desktop layout — Electron apps ship bundles under
 *      dirname(execPath)/resources/app/node_modules;
 *   3. the process cwd (host often starts at the app root).
 * Every failure degrades to "tool not registered" with a log line; the panel
 * and routes keep working without the agent tool.
 */
async function loadDshTools() {
  try {
    return await import('@deepseek-ai/dsh-tools')
  } catch { /* try explicit roots below */ }
  const pkgRoots = []
  try {
    pkgRoots.push(join(dirname(process.execPath), 'resources', 'app', 'node_modules', '@deepseek-ai', 'dsh-tools'))
  } catch { /* execPath unavailable */ }
  try {
    pkgRoots.push(join(process.cwd(), 'node_modules', '@deepseek-ai', 'dsh-tools'))
    pkgRoots.push(join(process.cwd(), 'resources', 'app', 'node_modules', '@deepseek-ai', 'dsh-tools'))
    // repo-layout fallback (dev hosts / tests): the checkout's own app dir
    pkgRoots.push(join(hereDir, '..', 'node_modules', '@deepseek-ai', 'dsh-tools'))
  } catch { /* cwd unavailable */ }
  for (const root of pkgRoots) {
    try {
      return await import(pathToFileURL(join(root, 'lib', 'index.js')).href)
    } catch { /* next root */ }
  }
  return null
}

/** Fire-and-forget registration; logs every outcome into the DSH log file. */
function registerAgentTool(ctx, { cache, loadConfig }) {
  const state = { ready: false }
  void (async () => {
    try {
      const mod = await loadDshTools()
      const defineTool = mod?.defineTool
      if (typeof defineTool !== 'function') {
        console.warn('[dsh-find:agentTool] @deepseek-ai/dsh-tools not resolvable — find_similar_repos not registered')
        return
      }
      if (typeof ctx?.tools?.register !== 'function') {
        console.warn('[dsh-find:agentTool] host tools service unavailable — find_similar_repos not registered')
        return
      }
      // m08472-2: the tool shares the route path's result cache, so the
      // per-turn auto trigger re-uses a search instead of re-spending quota.
      const runSearch = (args) => runAgentSearch(args, { cache, loadConfig })
      ctx.tools.register(defineAgentTool({ defineTool, runSearch }))
      state.ready = true
      console.warn('[dsh-find:agentTool] find_similar_repos registered (settings-gated, default off)')
    } catch (e) {
      console.warn('[dsh-find:agentTool] registration failed:', e?.message ?? String(e))
    }
  })()
  return state
}

/**
 * Shared plumbing for both session-model providers: resolve the host LLM and
 * the session's current model selection lazily (never in `inject`, so a
 * missing service can't break plugin load), log diagnostics to the DSH log
 * file, and swallow every failure into null so the pipeline falls back.
 */
function makeSessionRunner(ctx, label, work) {
  const log = (...args) => {
    try {
      // host.stderr output lands in the DSH log file
      console.warn(`[dsh-find:${label}]`, ...args)
    } catch { /* logging must never break the flow */ }
  }
  const probe = (name) => {
    try {
      return !!ctx.get(name)
    } catch (e) {
      return `err:${e?.message ?? e}`
    }
  }
  return async (input) => {
    const startedAt = Date.now()
    try {
      const llm = typeof ctx.get === 'function' ? ctx.get('llm') : null
      const adm = typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : null
      const selection = adm && typeof adm.currentSelection === 'function' ? adm.currentSelection() : null
      log('services llm=%s agentDefaultModel=%s (webServer=%s tools=%s) selection=%s',
        probe('llm'), probe('agentDefaultModel'), probe('webServer'), probe('tools'),
        JSON.stringify(selection ?? null))
      if (!llm || !selection) {
        log('unavailable -> fallback')
        return null
      }
      const out = await work(input, { llm, selection, log })
      log('result: %s (%dms)', out ? 'ok' : 'null (fallback)', Date.now() - startedAt)
      return out
    } catch (e) {
      log('failed: %s (%dms)', e?.stack ?? String(e), Date.now() - startedAt)
      return null
    }
  }
}

export function apply(ctx) {
  const sessionSummary = makeSessionRunner(ctx, 'sessionSummary', async (repos, { llm, selection, log }) => {
    try {
      const providers = llm.listProviders?.()
      if (Array.isArray(providers)) log('providers:', providers.map((p) => p?.id).join(','))
    } catch (e) {
      log('listProviders failed:', e?.message ?? String(e))
    }
    const map = await sessionModelSummaries(repos, { llm, selection, log })
    if (map) log('parse result: map size %d', map.size)
    return map
  })
  const sessionQueryRefine = makeSessionRunner(ctx, 'sessionQueries', async (intent, { llm, selection, log }) => {
    const queries = await sessionModelQueries(intent, { llm, selection, log })
    return queries
  })
  const sessionCompare = makeSessionRunner(ctx, 'sessionCompare', async ({ intent, repos, materials }, { llm, selection, log }) => {
    const report = await sessionModelCompare(intent, repos, materials, { llm, selection, log })
    if (report) log('report chars: %d', report.length)
    return report
  })

  const analyze = (path, opts = {}) => analyzeProject(path, { ...opts, sessionSummary, sessionQueryRefine })
  const compare = (path, repos, opts = {}) => runCompare(path, repos, { ...opts, sessionCompare })
  const cache = createResultCache() // TTL 10min, max 8 entries, config-change invalidates
  ctx.effect(() => registerAnalyzeRoute({
    webServer: ctx.webServer,
    loadConfig,
    saveConfig,
    analyzeProject: analyze,
    runCompare: compare,
    cache,
    guards: { rejectForeignOrigin: null, readBody: null },
  }), 'dsh-find: routes')

  // m07114: agent tool (settings-gated, default off) — registration happens
  // whenever dsh-tools resolves; the per-call config gate keeps the switch
  // instant.
  const toolState = registerAgentTool(ctx, { cache, loadConfig })

  // m08472: with the switch on, nudge the model once per turn to call the tool
  // for the session's project directory. Gated on the same setting, so turning
  // it off stops the reminders immediately. ctx.on is fiber-owned (disposed
  // with the plugin), so no extra effect wrapper is needed.
  registerAutoTrigger(ctx, { loadConfig, isReady: () => toolState.ready })
}
