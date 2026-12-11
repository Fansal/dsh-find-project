import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { readProjectIntent } from './intent.js'

/**
 * m08472: turn the settings switch into an actual trigger.
 *
 * The agent never calls a tool it has no reason to call, so an "enabled" flag
 * alone only helps when the human happens to ask for similar projects. This
 * module follows the host's own pattern (dsh-time-context, dsh-vision-router):
 * hook `agent/pre-step` and append ONE user-role reminder message that names
 * the tool and the project directory. The model still decides — the reminder
 * explicitly tells it to ignore the note when the turn is unrelated — so this
 * is a nudge, not a forced call.
 *
 * Injected once per turn (step 1) and never into subagent sessions, which keeps
 * the transcript readable. Cost stays bounded because the tool result cache
 * (10 min) absorbs repeat calls inside the same session.
 */

export const AUTO_SOURCE = 'dsh-find-project'

// m11655: a session budget. The reminder fires at most AUTO_BUDGET_PER_SESSION
// times per conversation — past that, a long session would re-nudge on every
// turn and burn GitHub quota on a project the user has already looked at. The
// counter is keyed by the session object (a WeakMap: session objects live as
// long as the conversation, so the entry dies with it and nothing leaks).
export const AUTO_BUDGET_PER_SESSION = 2
const sessionBudgets = new WeakMap()

function budgetExhausted(session) {
  if (!session || typeof session !== 'object') return false
  const used = sessionBudgets.get(session) ?? 0
  if (used >= AUTO_BUDGET_PER_SESSION) return true
  sessionBudgets.set(session, used + 1)
  return false
}

/** Build the reminder message. Plain object: same shape the host plugins use.
 *  m11047: `intent` (from readProjectIntent) lets the reminder point at the
 *  real project when the session cwd is not one — a bare directory name used
 *  to send the tool searching garbage terms and burn the GitHub quota. */
export function buildAutoReminder(cwd, intent = null) {
  const detected = typeof intent?.detectedPath === 'string' && intent.detectedPath && intent.detectedPath !== cwd
    ? intent.detectedPath
    : null
  const lines = [
    '[dsh-find-projects] 自动找项目已开启。',
    '',
  ]
  if (detected) {
    lines.push(`在回答本轮问题之前，先调用 find_similar_repos 工具，path 传项目目录：${detected}（在 ${cwd} 里识别到的项目）`)
  } else {
    lines.push(`在回答本轮问题之前，先调用 find_similar_repos 工具，path 传当前项目目录：${cwd}`)
  }
  if (!detected && (!intent || intent.nameSource === 'basename')) {
    lines.push('注意：当前目录没有识别到项目标记（package.json / git remote）——若要分析的项目在别的目录，path 请传那个目录。')
  }
  lines.push('（可选：keywords 传你认为更精准的检索词；evidence 在配置了 GitHub token 时默认开启、匿名时默认关闭，开启会附带候选的 README 摘要与高频 issue。）')
  lines.push('（关键词含中文时，GitHub 对中文短语的召回较弱：优先补一到两个英文术语，例如「终端复用」→ terminal multiplexer。）')
  lines.push('')
  lines.push('先打招呼再动手：调用前用一句话告诉用户你打算去找同类项目（例如「我先搜一下同类项目再回答」），让用户能当场叫停或补充方向。')
  lines.push('')
  lines.push('拿到结果后：')
  lines.push('- 本轮问题与「项目定位 / 功能 / 改进方向」相关 → 按工具输出末尾【请据此输出】的四节模板（功能差距 / 踩坑预警 / 架构借鉴 / 改进建议）给出对比报告；')
  lines.push('- 本轮问题与该主题无关（例如只查一个语法、跑一条命令）→ 忽略这条提醒，不要调用工具，也不要向用户提这件事。')
  lines.push('')
  lines.push('（配置 token 时首次调用约 9 次 GitHub 请求，匿名时默认只要列表约 5 次；同一目录 10 分钟内的重复调用走缓存，不再发请求。）')
  const text = lines.join('\n')
  return {
    role: 'user',
    id: `dsh-find-auto-${randomUUID()}`,
    content: [{ type: 'text', text }],
    source: {
      kind: AUTO_SOURCE,
      form: 'snapshot',
      sections: [{ name: 'dsh-find-projects', text }],
    },
  }
}

/**
 * Register the pre-step hook.
 * @param {object} ctx host plugin context
 * @param {{ loadConfig: () => Promise<object>, isReady?: () => boolean }} opts
 *   `isReady` reports whether the agent tool actually registered (no point
 *   nudging the model toward a tool that does not exist).
 */
export function registerAutoTrigger(ctx, { loadConfig, isReady = () => true } = {}) {
  if (typeof ctx?.on !== 'function') return
  const log = (...args) => {
    try {
      console.warn('[dsh-find:autoTrigger]', ...args)
    } catch { /* logging must never break the flow */ }
  }
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    try {
      if (!decision || decision.kind === 'reject') return decision
      if (payload?.signal?.aborted) return decision
      // once per turn: later steps of the same turn already carry the nudge
      if (payload?.step !== 1) return decision
      if (!isReady()) return decision
      const session = payload?.agent?.session
      if (session?.header?.origin === 'subagent') return decision
      const cwd = session?.header?.cwd
      if (typeof cwd !== 'string' || !isAbsolute(cwd)) return decision
      const config = await loadConfig()
      if (config?.agentTool?.enabled !== true) return decision
      const messages = Array.isArray(decision.messages) ? decision.messages : []
      if (messages.some((m) => typeof m?.id === 'string' && m.id.startsWith('dsh-find-auto-'))) {
        return decision
      }
      // m11655: the per-session budget is checked LAST, right before injecting,
      // so the counters only advance for reminders that actually get injected.
      if (budgetExhausted(session)) {
        log('session budget spent, reminder skipped')
        return decision
      }
      // m11047: read the intent once so the reminder can point at the real
      // project (child-project detection) instead of a directory-basename guess
      let intent = null
      try {
        intent = await readProjectIntent(cwd)
      } catch {
        intent = null // the tool itself reports no-project / no-metadata
      }
      return { ...decision, messages: [...messages, buildAutoReminder(cwd, intent)] }
    } catch (e) {
      log('skipped:', e?.message ?? String(e))
      return decision
    }
  }, { prepend: true })
}
