import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// m09862: "识别会话时对内容划分，再路由到对应数据源". The classification decides
// WHICH data source answers the search, so it must be cheap, deterministic and
// explainable — no model call, no guessing. Every decision records the evidence
// that produced it (`reasons`), so the tool output can say WHY it went to the
// catalog instead of GitHub.
//
// Categories are the ones the user named (dsh 插件 / skill / 应用) plus
// 'unknown' for everything else, which is the "直接通过 GitHub 搜索" branch.
export const CATEGORIES = Object.freeze(['dsh-plugin', 'skill', 'app', 'unknown'])

// A single weak marker is not enough to reroute a search: a repo that merely
// mentions "dsh" in its keywords is still an ordinary project. Two points is
// the floor (one strong marker, or two weak ones).
const MIN_SCORE = 2

function readJson(file) {
  try {
    const raw = readFileSync(file, 'utf-8')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function has(projectPath, ...parts) {
  if (!projectPath) return false
  try {
    return existsSync(join(projectPath, ...parts))
  } catch {
    return false
  }
}

function depNames(pkg) {
  const out = []
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
    const obj = pkg?.[field]
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) out.push(...Object.keys(obj))
  }
  return out
}

function keywordList(pkg, intent) {
  const out = []
  for (const source of [pkg?.keywords, intent?.keywords]) {
    if (Array.isArray(source)) out.push(...source.filter((k) => typeof k === 'string'))
  }
  return out
}

// --- dsh plugin markers -----------------------------------------------------
// The three that the DSH loader actually keys on (cordis.patch.yml id / the
// package.json `dsh` block / a @deepseek-ai peer), plus the naming convention.
function dshSignals(projectPath, pkg, keywords, reasons) {
  let score = 0
  if (has(projectPath, 'cordis.patch.yml')) {
    score += 3
    reasons.push('有 cordis.patch.yml（DSH bundle patch）')
  }
  const dshField = pkg?.dsh
  if (dshField && typeof dshField === 'object' && !Array.isArray(dshField)) {
    score += 3
    reasons.push(`package.json 有 dsh 字段（${Object.keys(dshField).join('/')}）`)
  }
  const deps = depNames(pkg)
  const dshDeps = deps.filter((d) => d.startsWith('@deepseek-ai/'))
  if (dshDeps.length) {
    score += 2
    reasons.push(`依赖 DSH 运行时（${dshDeps.slice(0, 3).join(', ')}）`)
  }
  if (keywords.some((k) => /^dsh$/i.test(k) || /dsh[-_]?plugin/i.test(k))) {
    score += 1
    reasons.push('关键词含 dsh / dsh-plugin')
  }
  return score
}

// --- skill markers ----------------------------------------------------------
// An agent skill IS a directory with SKILL.md at its root (that is what the
// skill loaders look for), optionally inside skills/<name>/.
function skillSignals(projectPath, reasons) {
  let score = 0
  if (has(projectPath, 'SKILL.md') || has(projectPath, 'skill.md')) {
    score += 3
    reasons.push('有 SKILL.md（agent skill 清单）')
  }
  if (has(projectPath, 'skills') || has(projectPath, '.claude', 'skills')) {
    score += 2
    reasons.push('有 skills/ 目录（skill 集合）')
  }
  return score
}

// --- app markers -----------------------------------------------------------
// "应用" = something a user runs, not a library it imports: an executable
// entry (bin), a desktop/web shell, or a bundled GUI stack.
const APP_DEPS = /^(electron|electron-builder|@electron\/|@tauri-apps\/|tauri|nw|@capacitor\/|react-native|expo)/i

function appSignals(projectPath, pkg, reasons) {
  let score = 0
  const bin = pkg?.bin
  if (typeof bin === 'string' || (bin && typeof bin === 'object')) {
    score += 2
    reasons.push('package.json 有 bin（可直接执行的程序）')
  }
  const deps = depNames(pkg)
  const gui = deps.filter((d) => APP_DEPS.test(d))
  if (gui.length) {
    score += 3
    reasons.push(`桌面/移动应用依赖（${gui.slice(0, 3).join(', ')}）`)
  }
  if (has(projectPath, 'index.html') || has(projectPath, 'src-tauri')) {
    score += 1
    reasons.push('有 index.html / src-tauri（应用外壳）')
  }
  return score
}

/**
 * Classify a local project into a data-source category.
 *
 * @param {string} projectPath absolute directory
 * @param {{ keywords?: string[] }} [intent] readProjectIntent output (optional;
 *   package.json is re-read here because classification needs fields the
 *   intent does not keep, e.g. `dsh`, `bin`, peerDependencies)
 * @returns {{ category: string, confidence: number, reasons: string[], scores: object }}
 */
export function classifyProject(projectPath, intent = {}) {
  const pkg = readJson(join(projectPath ?? '', 'package.json'))
  const keywords = keywordList(pkg, intent)
  const reasons = []
  const scores = {
    'dsh-plugin': dshSignals(projectPath, pkg, keywords, reasons),
    skill: skillSignals(projectPath, reasons),
    app: appSignals(projectPath, pkg, reasons),
  }

  // Precedence on ties: a dsh plugin that also ships a CLI is still a plugin
  // (its data source is the DSH catalog), so dsh > skill > app.
  let category = 'unknown'
  let best = MIN_SCORE - 1
  for (const name of ['dsh-plugin', 'skill', 'app']) {
    if (scores[name] > best) {
      best = scores[name]
      category = name
    }
  }
  if (category === 'unknown') reasons.length = 0

  // confidence = how much the winning score clears the floor, capped at 1
  const confidence = category === 'unknown' ? 0 : Math.min(1, Number((best / 6).toFixed(2)))
  return { category, confidence, reasons, scores }
}

/**
 * Which data sources answer a category, in order. GitHub is always the last
 * resort: an unmatched category goes straight there, and a matched one falls
 * back to it when its own source yields nothing.
 */
export function planSources(category) {
  if (category === 'dsh-plugin') return ['catalog', 'github']
  if (category === 'app') return ['npm', 'github']
  // m10364: the catalog also carries 221 entries under metadata.category
  // "skill" (measured 2026-11), so a skill search belongs there first instead
  // of burning GitHub quota. skills.sh itself has no public API (401/404).
  if (category === 'skill') return ['catalog', 'github']
  return ['github']
}
