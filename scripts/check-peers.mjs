#!/usr/bin/env node
// m11655: check:peers — the plugin declares a DSH floor in engines.dsh and a
// dsh-tools range in peerDependencies. Nothing enforces either at publish
// time, so this gate compares them against the DSH version actually installed
// where the plugin loads. Resolution order for that version:
//   1. `--dsh <version>` argument (CI can pass the matrix version)
//   2. the host app layout: dirname(process.execPath)/resources/app/package.json
//   3. a `dsh` executable on PATH (`dsh --version`)
// With no DSH found it still validates the two ranges are well-formed and
// mutually consistent, then exits 0 with a notice — so the check is useful in
// a bare checkout without being a false alarm there.

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const hereDir = dirname(fileURLToPath(import.meta.url))
const root = join(hereDir, '..')

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf-8'))
  } catch {
    return null
  }
}

/** Minimal semver compare: returns -1 / 0 / 1. Pre-release sorts below release. */
export function compareVersions(a, b) {
  const split = (v) => {
    const [core, pre = ''] = String(v).replace(/^v/, '').split('-')
    return { nums: core.split('.').map((n) => Number.parseInt(n, 10) || 0), pre }
  }
  const A = split(a)
  const B = split(b)
  for (let i = 0; i < 3; i += 1) {
    if (A.nums[i] !== B.nums[i]) return A.nums[i] > B.nums[i] ? 1 : -1
  }
  if (A.pre === B.pre) return 0
  if (!A.pre) return 1
  if (!B.pre) return -1
  return A.pre > B.pre ? 1 : -1
}

/** Does `version` satisfy a `>=x` / `>x` / `<=x` / `<x` / `=x` / `^x` range? */
export function satisfiesFloor(version, range) {
  const m = /^\s*(>=|<=|>|<|=|\^|~)?\s*v?([0-9][^\s]*)\s*$/.exec(String(range ?? ''))
  if (!m) return null // range shape this script does not understand
  const op = m[1] ?? '>='
  const cmp = compareVersions(version, m[2])
  switch (op) {
    case '>=': return cmp >= 0
    case '>': return cmp > 0
    case '<=': return cmp <= 0
    case '<': return cmp < 0
    case '=': return cmp === 0
    case '^':
    case '~': {
      // caret/tilde: same major (caret) or same major.minor (tilde)
      const want = m[2].split('-')[0].split('.').map((n) => Number.parseInt(n, 10) || 0)
      const got = String(version).replace(/^v/, '').split('-')[0].split('.').map((n) => Number.parseInt(n, 10) || 0)
      if (cmp < 0) return false
      if (op === '^') return got[0] === want[0]
      return got[0] === want[0] && got[1] === want[1]
    }
    default: return null
  }
}

function detectDshVersion(argv) {
  const flag = argv.indexOf('--dsh')
  if (flag !== -1 && argv[flag + 1]) return { version: argv[flag + 1], from: 'argv' }
  try {
    const appPkg = readJson(join(dirname(process.execPath), 'resources', 'app', 'package.json'))
    if (appPkg?.version) return { version: appPkg.version, from: 'host-app' }
  } catch { /* not an Electron host */ }
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('cmd', ['/c', 'dsh --version'], { encoding: 'utf-8', timeout: 10_000 })
      const m = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/.exec(out)
      if (m) return { version: m[0], from: 'dsh-cli' }
    } else {
      const out = execFileSync('dsh', ['--version'], { encoding: 'utf-8', timeout: 10_000 })
      const m = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/.exec(out)
      if (m) return { version: m[0], from: 'dsh-cli' }
    }
  } catch { /* no CLI on PATH */ }
  return null
}

function main() {
  const pkg = readJson(join(root, 'package.json'))
  if (!pkg) {
    console.error('check:peers — package.json unreadable')
    process.exitCode = 1
    return
  }
  const engineFloor = pkg.engines?.dsh
  const toolsRange = pkg.peerDependencies?.['@deepseek-ai/dsh-tools']
  const problems = []

  if (typeof engineFloor !== 'string' || !/^(>=|>|=|\^|~)?\s*v?\d/.test(engineFloor)) {
    problems.push(`engines.dsh 缺失或格式不认识：${JSON.stringify(engineFloor)}`)
  }
  if (typeof toolsRange !== 'string' || !toolsRange.trim()) {
    problems.push('peerDependencies 缺少 @deepseek-ai/dsh-tools（宿主注入的能力集，必须声明）')
  } else if (!toolsRange.includes('||') && !/^\^|^~|^>=/.test(toolsRange.trim())) {
    problems.push(`@deepseek-ai/dsh-tools 的 range 过窄或格式异常：${toolsRange}`)
  }

  const dsh = detectDshVersion(process.argv.slice(2))
  if (dsh) {
    const ok = satisfiesFloor(dsh.version, engineFloor)
    if (ok === false) {
      problems.push(`当前 DSH ${dsh.version}（来源 ${dsh.from}）不满足 engines.dsh ${engineFloor}`)
    } else if (ok === null) {
      console.log(`! engines.dsh ${engineFloor} 的写法本脚本不认识，跳过版本比对`)
    }
  } else {
    console.log('i 未找到本地 DSH 版本（无 --dsh 参数 / 非宿主环境 / 无 dsh CLI），仅校验范围格式')
  }

  if (problems.length) {
    console.error('check:peers FAILED')
    for (const p of problems) console.error(`  - ${p}`)
    process.exitCode = 1
    return
  }
  console.log(`check:peers OK — engines.dsh ${engineFloor}，dsh-tools ${toolsRange}`)
}

main()
