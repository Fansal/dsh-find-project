import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderAgentResultBody } from '../tool.js'

// ---- m11655: honest rendering, byte cap, material增量 ----

const repo = (over = {}) => ({
  full_name: 'x/y',
  html_url: 'https://github.com/x/y',
  description: 'a helper',
  stargazers_count: 5,
  language: 'JavaScript',
  relevance: 70,
  updated_at: '2026-11-01',
  topics: ['t1'],
  ...over,
})

function brief(over = {}) {
  return {
    enabled: true,
    project: { name: 'proj', language: 'JavaScript', path: '/p', keywords: ['a'], deps: [] },
    querySource: 'heuristic',
    poolSize: 1,
    returned: 1,
    repos: [repo()],
    ...over,
  }
}

test('unknown stars and relevance render as 未知, never as 0 (m11655)', () => {
  const text = renderAgentResultBody(brief({
    repos: [repo({ stargazers_count: undefined, relevance: undefined })],
  }))
  assert.match(text, /★未知/)
  assert.match(text, /相关度 未知/)
  assert.doesNotMatch(text, /★0 /)
  assert.doesNotMatch(text, /相关度 0 /)
})

test('a known zero still renders as 0 — 未知 is reserved for missing data', () => {
  const text = renderAgentResultBody(brief({ repos: [repo({ stargazers_count: 0, relevance: 0 })] }))
  assert.match(text, /★0/)
  assert.match(text, /相关度 0/)
})

test('the evidence header says the material is a snapshot (m11655)', () => {
  const text = renderAgentResultBody(brief({
    evidence: [{ full_name: 'x/y', readme_excerpt: '# x', top_issues: [] }],
  }))
  assert.match(text, /快照/)
})

test('dependency and top-level lines render when evidence carries them (m11655)', () => {
  const text = renderAgentResultBody(brief({
    evidence: [{
      full_name: 'x/y',
      readme_excerpt: '# x',
      dependencies: ['undici', 'zod'],
      top_level: ['src', 'docs', 'package.json'],
    }],
  }))
  assert.match(text, /依赖：undici \/ zod/)
  assert.match(text, /顶层目录：src \/ docs \/ package\.json/)
})

test('a long dependency list is summarized instead of dumped (m11655)', () => {
  const deps = Array.from({ length: 15 }, (_, i) => `dep${i}`)
  const text = renderAgentResultBody(brief({ evidence: [{ full_name: 'x/y', dependencies: deps }] }))
  assert.match(text, /等 15 个/)
})

test('the byte cap trims the payload and always discloses the cuts (m11655)', () => {
  const repos = Array.from({ length: 40 }, (_, i) => repo({
    full_name: `owner${i}/repo${i}`,
    description: 'x'.repeat(1200),
    topics: ['t1', 't2', 't3'],
  }))
  const evidence = Array.from({ length: 2 }, (_, i) => ({
    full_name: `owner${i}/repo${i}`,
    readme_excerpt: 'body '.repeat(900),
    top_issues: [{ title: `issue ${i}`, comments: 4 }],
    dependencies: ['undici'],
    top_level: ['src'],
  }))
  const text = renderAgentResultBody(brief({ poolSize: 40, returned: 40, repos, evidence }))
  assert.ok(text.length < 20_000, `cap did not apply: ${text.length}`)
  assert.match(text, /已做裁剪/)
  assert.match(text, /字符上限/)
})

test('a brief under the cap carries no trim note (m11655)', () => {
  const text = renderAgentResultBody(brief())
  assert.doesNotMatch(text, /已做裁剪/)
})

test('the keyword-mode query hint renders as a warning line (m11655)', () => {
  const text = renderAgentResultBody(brief({
    project: null,
    querySource: 'agent-keywords',
    queryHint: '检索词含中文（终端复用）：建议补英文术语重试',
  }))
  assert.match(text, /⚠️/)
  assert.match(text, /建议补英文术语重试/)
})

test('the empty-result branch also surfaces the hint (m11655)', () => {
  const text = renderAgentResultBody(brief({
    project: null,
    querySource: 'agent-keywords',
    poolSize: 0,
    returned: 0,
    repos: [],
    queryHint: '检索词含中文（终端复用）：建议补英文术语重试',
  }))
  assert.match(text, /没有找到结果/)
  assert.match(text, /建议补英文术语重试/)
})
