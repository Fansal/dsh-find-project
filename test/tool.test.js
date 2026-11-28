import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  AGENT_TOOL_DEFAULT_LIMIT,
  AGENT_TOOL_MAX_LIMIT,
  AGENT_TOOL_NAME,
  defineAgentTool,
  normalizeAgentLimit,
  parseAgentKeywords,
  renderAgentResult,
  runAgentSearch,
} from '../tool.js'
import { ProjectError } from '../analyze.js'
import { GithubError } from '../github.js'

// ---- limit + keyword parsing ----

test('normalizeAgentLimit clamps into [1, MAX] and defaults when unusable', () => {
  assert.equal(normalizeAgentLimit(3), 3)
  assert.equal(normalizeAgentLimit('5'), 5)
  assert.equal(normalizeAgentLimit(0), AGENT_TOOL_DEFAULT_LIMIT)
  assert.equal(normalizeAgentLimit(-2), AGENT_TOOL_DEFAULT_LIMIT)
  assert.equal(normalizeAgentLimit('many'), AGENT_TOOL_DEFAULT_LIMIT)
  assert.equal(normalizeAgentLimit(null), AGENT_TOOL_DEFAULT_LIMIT)
  assert.equal(normalizeAgentLimit(99), AGENT_TOOL_MAX_LIMIT)
})

test('parseAgentKeywords splits on whitespace/punctuation, sanitizes, dedupes, caps at 8', () => {
  assert.deepEqual(parseAgentKeywords('a, b  c、d'), ['a', 'b', 'c', 'd'])
  assert.deepEqual(parseAgentKeywords('x"y'), ['x y']) // operator chars -> space
  assert.deepEqual(parseAgentKeywords('dup dup z'), ['dup', 'z'])
  assert.equal(parseAgentKeywords('one two three four five six seven eight nine').length, 8)
  assert.deepEqual(parseAgentKeywords(''), [])
  assert.deepEqual(parseAgentKeywords(null), [])
})

// ---- gating (m07114: settings-gated, default off) ----

test('runAgentSearch returns the disabled notice without touching analyze', async () => {
  let called = false
  const out = await runAgentSearch({ path: 'D:/p' }, {
    config: { agentTool: { enabled: false } },
    analyze: async () => { called = true; return {} },
  })
  assert.equal(out.enabled, false)
  assert.match(out.message, /设置/)
  assert.equal(called, false)
})

test('runAgentSearch rejects a missing path with bad-path', async () => {
  const out = await runAgentSearch({}, { config: { agentTool: { enabled: true } } })
  assert.equal(out.enabled, true)
  assert.equal(out.error, 'bad-path')
})

// ---- happy path ----

const okAnalyze = async (path, opts) => {
  okAnalyze.seen = { path, ...opts }
  return {
    repos: [{
      full_name: 'x/y', html_url: 'https://github.com/x/y', description: 'a helper',
      stargazers_count: 5, language: 'JavaScript', relevance: 70,
      updated_at: '2026-11-01T12:00:00Z', topics: ['t1', 't2', 't3', 't4', 't5', 't6'],
    }],
    source: 'heuristic', nameSource: 'pkg', limit: 8, totalPool: 9,
    detectedPath: null, compareCandidates: [], projectName: 'proj', projectLanguage: 'JavaScript',
  }
}

test('runAgentSearch maps repos into a lossless-JSON result and clamps the limit', async () => {
  const out = await runAgentSearch({ path: 'D:/p', keywords: 'a, b c', limit: 99 }, { config: { agentTool: { enabled: true } }, analyze: okAnalyze })
  assert.equal(out.enabled, true)
  assert.deepEqual(out.project, { name: 'proj', language: 'JavaScript', path: 'D:/p', detectedPath: null })
  assert.equal(out.querySource, 'agent-keywords')
  assert.equal(out.poolSize, 9)
  assert.equal(out.returned, 1)
  assert.equal(out.repos[0].updated_at, '2026-11-01')
  assert.deepEqual(out.repos[0].topics, ['t1', 't2', 't3', 't4', 't5'])
  // lossless round-trip: no undefined anywhere (the tool framework's contract)
  assert.deepEqual(JSON.parse(JSON.stringify(out)), out)
  // limit clamped to the tool max, not the panel config value
  assert.equal(okAnalyze.seen.config.limit, AGENT_TOOL_MAX_LIMIT)
  // keywords parsed and forwarded as the override
  assert.deepEqual(okAnalyze.seen.keywordOverride, ['a', 'b', 'c'])
})

test('runAgentSearch heuristic mode passes no keywordOverride', async () => {
  const out = await runAgentSearch({ path: 'D:/p' }, { config: { agentTool: { enabled: true } }, analyze: okAnalyze })
  assert.equal(out.querySource, 'heuristic')
  assert.equal(okAnalyze.seen.keywordOverride, undefined)
})

// ---- error mapping ----

test('runAgentSearch maps ProjectError codes', async () => {
  const out = await runAgentSearch({ path: 'D:/p' }, {
    config: { agentTool: { enabled: true } },
    analyze: async () => { throw new ProjectError('no-metadata', '未找到项目元数据') },
  })
  assert.equal(out.error, 'no-metadata')
  assert.match(out.message, /项目元数据/)
})

test('runAgentSearch maps GitHub status errors', async () => {
  const mk = (err) => runAgentSearch({ path: 'D:/p' }, { config: { agentTool: { enabled: true } }, analyze: async () => { throw err } })
  assert.equal((await mk(new GithubError(403, 'rate'))).error, 'rate-limit')
  assert.equal((await mk(new GithubError(401, 'auth'))).error, 'auth')
  assert.equal((await mk(new GithubError(0, 'net'))).error, 'network')
  assert.equal((await mk(new GithubError('tls', 'cert'))).error, 'tls')
})

// ---- rendering ----

test('renderAgentResult renders the disabled notice, errors, and the ranked list', () => {
  assert.match(renderAgentResult({ enabled: false, message: '已关闭' }), /已关闭/)
  assert.match(renderAgentResult({ enabled: true, error: 'rate-limit', message: '限流' }), /rate-limit/)
  const ok = renderAgentResult({
    enabled: true,
    project: { name: 'proj', language: 'JavaScript', path: 'D:/p', detectedPath: null },
    querySource: 'heuristic', poolSize: 9, returned: 1,
    repos: [{ full_name: 'x/y', html_url: 'https://github.com/x/y', description: 'a helper', stargazers_count: 5, language: 'JavaScript', relevance: 70, updated_at: '2026-11-01', topics: [] }],
  })
  assert.match(ok, /「proj」/)
  assert.match(ok, /JavaScript/)
  assert.match(ok, /x\/y/)
  assert.match(ok, /★5/)
  assert.match(ok, /相关度 70/)
  assert.match(ok, /https:\/\/github\.com\/x\/y/)
  const empty = renderAgentResult({ enabled: true, project: { name: 'proj' }, querySource: 'heuristic', poolSize: 0, returned: 0, repos: [] })
  assert.match(empty, /没有找到结果/)
  assert.match(empty, /同义词/)
})

// ---- tool definition ----

test('defineAgentTool builds the find_similar_repos definition via the injected defineTool', async () => {
  const def = defineAgentTool({ defineTool: (d) => d, runSearch: async (args) => ({ args }) })
  assert.equal(def.name, AGENT_TOOL_NAME)
  assert.equal(def.parameters.path.required, true)
  assert.deepEqual(def.output.schema, { type: 'object', additionalProperties: true })
  const exec = await def.execute({ path: 'P', keywords: 'k', limit: 3 })
  assert.deepEqual(exec.args, { path: 'P', keywords: 'k', limit: 3 })
  const rendered = def.output.render({}, { enabled: false, message: 'm' })
  assert.equal(rendered[0].type, 'text')
  assert.equal(rendered[0].text, 'm')
})

test('defineAgentTool throws without defineTool', () => {
  assert.throws(() => defineAgentTool({}))
})
