import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'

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

/** Build the reminder message. Plain object: same shape the host plugins use. */
export function buildAutoReminder(cwd) {
  const text = [
    '[dsh-find-projects] 自动找项目已开启。',
    '',
    `在回答本轮问题之前，先调用 find_similar_repos 工具，path 传当前项目目录：${cwd}`,
    '（可选：keywords 传你认为更精准的检索词；evidence 在配置了 GitHub token 时默认开启、匿名时默认关闭，开启会附带候选的 README 摘要与高频 issue。）',
    '',
    '拿到结果后：',
    '- 本轮问题与「项目定位 / 功能 / 改进方向」相关 → 按工具输出末尾【请据此输出】的四节模板（功能差距 / 踩坑预警 / 架构借鉴 / 改进建议）给出对比报告；',
    '- 本轮问题与该主题无关（例如只查一个语法、跑一条命令）→ 忽略这条提醒，不要调用工具，也不要向用户提这件事。',
    '',
    '（配置 token 时首次调用约 9 次 GitHub 请求，匿名时默认只要列表约 5 次；同一目录 10 分钟内的重复调用走缓存，不再发请求。）',
  ].join('\n')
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
      return { ...decision, messages: [...messages, buildAutoReminder(cwd)] }
    } catch (e) {
      log('skipped:', e?.message ?? String(e))
      return decision
    }
  }, { prepend: true })
}
