import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runAgentSearch } from '../tool.js'

// ---- m11655: Chinese keyword detection in keyword mode ----

function stub(pages) {
  let calls = 0
  const s = async () => {
    calls += 1
    return pages[Math.min(calls - 1, pages.length - 1)] ?? []
  }
  s.calls = () => calls
  return s
}

const oneRepo = [[{ full_name: 'x/term', html_url: 'https://github.com/x/term', description: 'terminal', stargazers_count: 12, language: 'Go', updated_at: '2026-11-01T00:00:00Z', topics: [] }]]

test('a Chinese keyword yields a queryHint instead of silent emptiness (m11655)', async () => {
  const out = await runAgentSearch({ keywords: '终端复用', evidence: false }, {
    config: { agentTool: { enabled: true } },
    searchRepositories: stub(oneRepo),
  })
  assert.equal(out.mode, 'keywords')
  assert.match(String(out.queryHint), /中文/)
  assert.match(String(out.queryHint), /终端复用/)
})

test('an all-English keyword set produces no hint (m11655)', async () => {
  const out = await runAgentSearch({ keywords: 'terminal multiplexer', evidence: false }, {
    config: { agentTool: { enabled: true } },
    searchRepositories: stub(oneRepo),
  })
  assert.equal(out.queryHint, null)
})

test('the hint survives even when the search returns nothing (m11655)', async () => {
  const out = await runAgentSearch({ keywords: '终端复用', evidence: false }, {
    config: { agentTool: { enabled: true } },
    searchRepositories: stub([[]]),
  })
  assert.equal(out.repos.length, 0)
  assert.match(String(out.queryHint), /中文/)
})
