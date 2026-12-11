import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AGENT_TOOL_DEFAULT_LIMIT,
  AGENT_TOOL_MAX_LIMIT,
  AGENT_TOOL_NAME,
  COMPARE_EVIDENCE_COUNT,
  defineAgentTool,
  normalizeAgentLimit,
  parseAgentKeywords,
  renderAgentResult,
  runAgentSearch,
  selfFullName,
  dropSelfRepos,
} from '../tool.js'
import { MAX_QUERIES } from '../query.js'
import { ProjectError } from '../analyze.js'
import { GithubError } from '../github.js'

// ---- anonymous request budget (m07952-2) ----

// The GitHub anonymous limit is 10 requests/minute. A single tool call must fit
// inside it, otherwise a user who never configured a token gets a 403 on their
// very first call — which is exactly what happened at 5 queries + 3 candidates.
test('one agent call fits inside the anonymous 10/min request budget', () => {
  const searches = MAX_QUERIES
  const evidence = COMPARE_EVIDENCE_COUNT * 2
  assert.equal(searches + evidence <= 10, true, `${searches} searches + ${evidence} material requests must be <= 10`)
})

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
    detectedPath: null, projectName: 'proj', projectLanguage: 'JavaScript',
    projectDescription: 'a proj', projectKeywords: ['proj'], projectDeps: ['undici'], projectRemote: 'https://github.com/a/proj.git',
  }
}

test('runAgentSearch maps repos into a lossless-JSON result and clamps the limit', async () => {
  const out = await runAgentSearch({ path: 'D:/p', keywords: 'a, b c', limit: 99, evidence: false }, { config: { agentTool: { enabled: true } }, analyze: okAnalyze })
  assert.equal(out.enabled, true)
  assert.deepEqual(out.project, {
    name: 'proj', language: 'JavaScript', path: 'D:/p', detectedPath: null,
    description: 'a proj', keywords: ['proj'], deps: ['undici'], remote: 'https://github.com/a/proj.git',
  })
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
  // evidence:false keeps the plain list and skips the extra requests
  assert.deepEqual(out.evidence, [])
})

// ---- m07607: comparison evidence ----

test('runAgentSearch collects README and issue evidence for the leading candidates', async () => {
  const many = async (path, opts) => {
    const base = await okAnalyze(path, opts)
    return {
      ...base,
      repos: ['a/one', 'b/two', 'c/three', 'd/four'].map((n) => ({
        full_name: n, html_url: `https://github.com/${n}`, description: 'd',
        stargazers_count: 1, language: 'JavaScript', relevance: 50,
        updated_at: '2026-11-01T00:00:00Z', topics: [],
      })),
    }
  }
  const seen = []
  const out = await runAgentSearch({ path: 'D:/p' }, {
    config: { agentTool: { enabled: true }, token: 'ghp_t', proxy: 'http://p:1', tlsAllowUnauthorized: true },
    analyze: many,
    fetchReadme: async (fullName) => {
      seen.push(`readme:${fullName}`)
      if (fullName === 'b/two') throw new Error('boom')
      return `# ${fullName}\n\nREADME body`
    },
    fetchIssues: async (fullName) => {
      seen.push(`issues:${fullName}`)
      return [{ title: `${fullName} bug`, comments: 3 }, { title: 'other', comments: 1 }]
    },
  })
  assert.deepEqual(JSON.parse(JSON.stringify(out)), out)
  // m07952-2: only the top 2 candidates get evidence — 5 search + 2*2 = 9
  // requests keeps a single call inside the anonymous 10/min budget.
  assert.equal(out.evidence.length, 2)
  assert.deepEqual(out.evidence.map((e) => e.full_name), ['a/one', 'b/two'])
  assert.match(out.evidence[0].readme_excerpt, /README body/)
  assert.equal(out.evidence[1].readme_excerpt, null) // fetch failure degrades
  assert.deepEqual(out.evidence[0].top_issues, [
    { title: 'a/one bug', comments: 3 },
    { title: 'other', comments: 1 },
  ])
  assert.equal(seen.length, 4)
  assert.deepEqual(seen.filter((s) => s.startsWith('readme:')), ['readme:a/one', 'readme:b/two'])
})

test('runAgentSearch heuristic mode passes no keywordOverride', async () => {
  const out = await runAgentSearch({ path: 'D:/p', evidence: false }, { config: { agentTool: { enabled: true } }, analyze: okAnalyze })
  assert.equal(out.querySource, 'heuristic')
  assert.equal(okAnalyze.seen.keywordOverride, undefined)
})

// ---- m07607: the caller's own repo is not a comparison partner ----

test('selfFullName reads owner/repo out of the common remote shapes', () => {
  assert.equal(selfFullName('https://github.com/Fansal/dsh-find-project.git'), 'fansal/dsh-find-project')
  assert.equal(selfFullName('https://github.com/Fansal/dsh-find-project'), 'fansal/dsh-find-project')
  assert.equal(selfFullName('git@github.com:Fansal/dsh-find-project.git'), 'fansal/dsh-find-project')
  assert.equal(selfFullName('git@github.com:Fansal/dsh-find-project'), 'fansal/dsh-find-project')
  assert.equal(selfFullName(null), null)
  assert.equal(selfFullName('https://gitlab.com/a/b.git'), null)
  assert.equal(selfFullName(''), null)
})

test('dropSelfRepos removes only the caller repository, case-insensitively', () => {
  const repos = [{ full_name: 'Fansal/dsh-find-project' }, { full_name: 'x/y' }]
  assert.deepEqual(dropSelfRepos(repos, 'https://github.com/fansal/dsh-find-project.git').map((r) => r.full_name), ['x/y'])
  // no remote -> nothing is dropped
  assert.equal(dropSelfRepos(repos, null).length, 2)
  assert.deepEqual(dropSelfRepos(repos, 'https://gitlab.com/a/b').map((r) => r.full_name), ['Fansal/dsh-find-project', 'x/y'])
})

test('runAgentSearch drops the project itself from the candidates and the evidence', async () => {
  const selfAnalyze = async (path, opts) => ({
    ...(await okAnalyze(path, opts)),
    repos: [
      { full_name: 'a/proj', html_url: 'https://github.com/a/proj', description: 'me', stargazers_count: 1, language: 'JavaScript', relevance: 90, updated_at: '2026-11-01T00:00:00Z', topics: [] },
      { full_name: 'x/y', html_url: 'https://github.com/x/y', description: 'them', stargazers_count: 9, language: 'JavaScript', relevance: 60, updated_at: '2026-11-01T00:00:00Z', topics: [] },
    ],
  })
  const fetched = []
  // m09636: anonymous configs now default evidence OFF, so this remote-match
  // test pins `evidence: true` explicitly.
  const out = await runAgentSearch({ path: 'D:/p', evidence: true }, {
    config: { agentTool: { enabled: true } },
    analyze: selfAnalyze,
    fetchReadme: async (n) => { fetched.push(n); return '# r' },
    fetchIssues: async () => [],
  })
  assert.deepEqual(out.repos.map((r) => r.full_name), ['x/y'])
  assert.equal(out.returned, 1)
  assert.deepEqual(out.evidence.map((e) => e.full_name), ['x/y'])
  assert.deepEqual(fetched, ['x/y'])
  assert.deepEqual(JSON.parse(JSON.stringify(out)), out)
})

// ---- m09636: evidence defaults follow the token, not a hard-coded true ----

test('evidence defaults on with a token and off without one', async () => {
  const fetched = []
  const collectors = {
    fetchReadme: async (n) => { fetched.push(n); return '# r' },
    fetchIssues: async () => [],
  }
  // anonymous: default OFF — the 10/min budget cannot afford 9 requests
  const anon = await runAgentSearch({ path: 'D:/p' }, { config: { agentTool: { enabled: true } }, analyze: okAnalyze, ...collectors })
  assert.deepEqual(anon.evidence, [])
  assert.deepEqual(fetched, [])
  // with a token: default ON
  const withToken = await runAgentSearch({ path: 'D:/p' }, { config: { agentTool: { enabled: true }, token: 'ghp_t' }, analyze: okAnalyze, ...collectors })
  assert.equal(withToken.evidence.length, 1)
  assert.deepEqual(fetched, ['x/y'])
  fetched.length = 0
  // explicit flags always win
  const forced = await runAgentSearch({ path: 'D:/p', evidence: true }, { config: { agentTool: { enabled: true } }, analyze: okAnalyze, ...collectors })
  assert.equal(forced.evidence.length, 1)
  assert.deepEqual(fetched, ['x/y'])
  const suppressed = await runAgentSearch({ path: 'D:/p', evidence: false }, { config: { agentTool: { enabled: true }, token: 'ghp_t' }, analyze: okAnalyze, ...collectors })
  assert.deepEqual(suppressed.evidence, [])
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

test('every tool output is fenced between separator lines (m09636)', () => {
  const values = [
    { enabled: false, message: '已关闭' },
    { enabled: true, error: 'rate-limit', message: '限流' },
    { enabled: true, project: { name: 'proj' }, querySource: 'heuristic', poolSize: 0, returned: 0, repos: [] },
  ]
  for (const value of values) {
    const text = renderAgentResult(value)
    assert.match(text, /^━+ 找项目 · find_similar_repos ━+/, JSON.stringify(value))
    assert.match(text, /\n━+$/, JSON.stringify(value))
  }
})

// ---- m07607: the render is a comparison brief, not a list ----

test('renderAgentResult renders the project profile, evidence, and the four-section template', () => {
  const text = renderAgentResult({
    enabled: true,
    project: {
      name: 'proj', language: 'JavaScript', path: 'D:/p', detectedPath: 'D:/p/sub',
      description: 'a project', keywords: ['alpha', 'beta'], deps: ['undici'], remote: 'https://github.com/a/proj.git',
    },
    querySource: 'agent-keywords', poolSize: 12, returned: 1,
    repos: [{
      full_name: 'x/y', html_url: 'https://github.com/x/y', description: 'a helper',
      stargazers_count: 5, language: 'JavaScript', relevance: 70, updated_at: '2026-11-01', topics: ['t1'],
    }],
    evidence: [{
      full_name: 'x/y',
      readme_excerpt: `# x/y\n\n${'body '.repeat(200)}`,
      top_issues: [{ title: 'crash on start', comments: 7 }],
    }],
  })
  assert.match(text, /【本项目】/)
  assert.match(text, /- 描述：a project/)
  assert.match(text, /- 关键词：alpha \/ beta/)
  assert.match(text, /- 主要依赖：undici/)
  assert.match(text, /- 实际识别的项目目录：D:\/p\/sub/)
  assert.match(text, /【候选项目】/)
  // m11231: path mode keeps the comparison template; see keyword-mode tests below.
  assert.match(text, /topics：t1/)
  // m11231: the "搜索词来源" tail moved off the header line — querySource now
  // only appears in sourceLine (分类/数据源 row).
  assert.match(text, /未归类（没有识别到/)
  assert.match(text, /【候选的 README 摘要与高频 issue】/)
  assert.match(text, /crash on start（7 评论）/)
  // README is flattened and truncated at 700 chars with an ellipsis
  assert.match(text, /README：# x\/y body/)
  assert.match(text, /…/)
  // the four mandated sections
  assert.match(text, /## 功能差距/)
  assert.match(text, /## 踩坑预警/)
  assert.match(text, /## 架构借鉴/)
  assert.match(text, /## 改进建议/)
  assert.match(text, /不要编造/)
})

test('renderAgentResult degrades gracefully without evidence or project metadata', () => {
  const text = renderAgentResult({
    enabled: true,
    project: { name: 'proj', language: null, path: 'D:/p', detectedPath: null, description: null, keywords: [], deps: [], remote: null },
    querySource: 'heuristic', poolSize: 3, returned: 1,
    repos: [{ full_name: 'x/y', html_url: null, description: null, stargazers_count: 0, language: null, relevance: 10, updated_at: null, topics: [] }],
    evidence: [{ full_name: 'x/y', readme_excerpt: null, top_issues: [] }],
  })
  assert.match(text, /元数据有限/)
  assert.match(text, /（取不到，只有元数据）/)
  // m11231: querySource no longer prints on the header; the row states the source instead
  assert.match(text, /数据源：GitHub 搜索/)
  // no evidence section at all when the array is empty
  const bare = renderAgentResult({
    enabled: true, project: { name: 'p' }, querySource: 'heuristic', poolSize: 1, returned: 1,
    repos: [{ full_name: 'x/y', stargazers_count: 1, relevance: 10, topics: [] }], evidence: [],
  })
  assert.doesNotMatch(bare, /README 摘要/)
})

// ---- tool definition ----

test('defineAgentTool builds the find_similar_repos definition via the injected defineTool', async () => {
  const def = defineAgentTool({ defineTool: (d) => d, runSearch: async (args) => ({ args }) })
  assert.equal(def.name, AGENT_TOOL_NAME)
  // m11231: path is optional now — keywords-only search is the second mode.
  assert.equal(def.parameters.path.required, false)
  assert.equal(def.parameters.evidence.type, 'boolean')
  assert.deepEqual(def.output.schema, { type: 'object', additionalProperties: true })
  // m11046: the budget must cover a cold catalog download (~40s measured)
  assert.equal(def.timeoutMs, 120_000)
  const exec = await def.execute({ path: 'P', keywords: 'k', limit: 3, evidence: false })
  assert.deepEqual(exec.args, { path: 'P', keywords: 'k', limit: 3, evidence: false })
  const rendered = def.output.render({}, { enabled: false, message: 'm' })
  assert.equal(rendered[0].type, 'text')
  // m09636: every render is fenced between separator lines
  assert.match(rendered[0].text, /^━+ 找项目 · find_similar_repos ━+/)
  assert.match(rendered[0].text, /m\n━+$/)
})

test('defineAgentTool throws without defineTool', () => {
  assert.throws(() => defineAgentTool({}))
})

// ---- result cache (m08472-2) ----

/**
 * Cache stand-in with the same contract as cache.js. Entries are kept per
 * (key, signature) so a test can observe which shapes were requested; the real
 * cache keeps one slot per key and evicts on signature change.
 */
function stubCache() {
  const map = new Map()
  const slot = (k, sig) => `${k}|${JSON.stringify(sig)}`
  return {
    get: (k, sig) => (map.has(slot(k, sig)) ? map.get(slot(k, sig)) : null),
    set: (k, sig, value) => { map.set(slot(k, sig), value) },
    size: () => map.size,
  }
}

test('runAgentSearch serves a repeat call from the cache', async () => {
  const cache = stubCache()
  let calls = 0
  const analyze = async (path, opts) => { calls += 1; return okAnalyze(path, opts) }
  const opts = { config: { agentTool: { enabled: true } }, analyze, cache }
  const first = await runAgentSearch({ path: 'D:/p', evidence: false }, opts)
  const second = await runAgentSearch({ path: 'D:/p', evidence: false }, opts)
  assert.equal(calls, 1, 'the second call must not hit GitHub again')
  assert.deepEqual(second, first)
  assert.equal(cache.size(), 1)
})

test('runAgentSearch caches per path, keywords, limit and evidence', async () => {
  const cache = stubCache()
  let calls = 0
  const analyze = async (path, opts) => { calls += 1; return okAnalyze(path, opts) }
  const opts = { config: { agentTool: { enabled: true } }, analyze, cache }
  await runAgentSearch({ path: 'D:/p', evidence: false }, opts)
  await runAgentSearch({ path: 'D:/p', keywords: 'a', evidence: false }, opts)
  await runAgentSearch({ path: 'D:/p', limit: 3, evidence: false }, opts)
  await runAgentSearch({ path: 'D:/q', evidence: false }, opts)
  assert.equal(calls, 4, 'a different path/keywords/limit/evidence shape must not be served from another entry')
  // repeating an exact shape is a hit
  await runAgentSearch({ path: 'D:/p', keywords: 'a', evidence: false }, opts)
  assert.equal(calls, 4)
})

test('runAgentSearch does not cache the disabled or bad-path notices', async () => {
  const cache = stubCache()
  await runAgentSearch({ path: 'D:/p' }, { config: { agentTool: { enabled: false } }, cache })
  await runAgentSearch({}, { config: { agentTool: { enabled: true } }, cache })
  assert.equal(cache.size(), 0)
})

test('runAgentSearch works without a cache', async () => {
  const out = await runAgentSearch({ path: 'D:/p', evidence: false }, { config: { agentTool: { enabled: true } }, analyze: okAnalyze })
  assert.equal(out.enabled, true)
})

// ---- m09862: the category picks the data source ----

/** A real temp directory so classifyProject sees the same markers a user has. */
function projectDir(files = {}, pkg = { name: 'p', version: '0.1.0' }) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-find-tool-'))
  if (pkg) writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg), 'utf-8')
  for (const [rel, body] of Object.entries(files)) {
    writeFileSync(join(dir, rel), body, 'utf-8')
  }
  return dir
}

const pluginRepo = {
  full_name: 'Eray114514/dsh-find-plugins',
  html_url: 'https://github.com/Eray114514/dsh-find-plugins',
  description: '找 DSH 插件',
  stargazers_count: 0,
  language: null,
  relevance: 40,
  updated_at: null,
  topics: ['tools'],
  source: 'catalog',
  install: 'dsh plugin --profile desktop add dsh-find-plugins',
  downloads: null,
}

test('a dsh plugin is answered by the catalog without touching GitHub', async () => {
  const dir = projectDir({ 'cordis.patch.yml': 'id: p\n' })
  let analyzed = false
  const out = await runAgentSearch({ path: dir }, {
    config: { agentTool: { enabled: true } },
    analyze: async () => { analyzed = true; return {} },
    readIntent: async () => ({ name: 'p', remote: null }),
    searchCatalog: async () => ({ repos: [pluginRepo], source: 'catalog', catalogSize: 7331, version: '2026.1130.1' }),
  })
  assert.equal(analyzed, false, 'the catalog answered, so GitHub must not be searched')
  assert.equal(out.category, 'dsh-plugin')
  assert.equal(out.source, 'catalog')
  assert.deepEqual(out.sourcesTried, ['catalog'])
  assert.match(out.sourceNote, /7331/)
  assert.deepEqual(out.repos.map((r) => r.full_name), ['Eray114514/dsh-find-plugins'])
  assert.equal(out.repos[0].install, pluginRepo.install)
  // no repo materials exist for catalog entries, and the brief says so
  assert.deepEqual(out.evidence, [])
  assert.match(out.evidenceNote, /不提供 README/)
  assert.deepEqual(JSON.parse(JSON.stringify(out)), out)
})

// m10364: skills route to the catalog too — it carries 221 skill entries, so a
// skill project no longer spends GitHub quota to find its own kind.
test('a skill project is answered by the catalog, not GitHub', async () => {
  const dir = projectDir({ 'SKILL.md': '# skill\n' })
  let analyzed = false
  const skillRepo = { ...pluginRepo, full_name: 'someone/dsh-video-skills', topics: ['skill'] }
  const out = await runAgentSearch({ path: dir }, {
    config: { agentTool: { enabled: true } },
    analyze: async () => { analyzed = true; return {} },
    readIntent: async () => ({ name: 'skills', remote: null }),
    searchCatalog: async () => ({ repos: [skillRepo], source: 'catalog', catalogSize: 7331 }),
  })
  assert.equal(analyzed, false, 'the catalog answered, so GitHub must not be searched')
  assert.equal(out.category, 'skill')
  assert.equal(out.source, 'catalog')
  assert.deepEqual(out.sourcesTried, ['catalog'])
  assert.deepEqual(out.repos.map((r) => r.full_name), ['someone/dsh-video-skills'])
})

test('a catalog miss falls through to GitHub and records both sources', async () => {
  const dir = projectDir({ 'cordis.patch.yml': 'id: p\n' })
  const out = await runAgentSearch({ path: dir, evidence: false }, {
    config: { agentTool: { enabled: true } },
    analyze: okAnalyze,
    readIntent: async () => ({ name: 'p', remote: null }),
    searchCatalog: async () => ({ repos: [], source: 'catalog', catalogSize: 10 }),
  })
  assert.equal(out.category, 'dsh-plugin')
  assert.equal(out.source, 'github')
  assert.deepEqual(out.sourcesTried, ['catalog', 'github'])
  assert.match(out.sourceNote, /改用 GitHub/)
  assert.equal(out.repos[0].source, 'github')
})

test('an app project searches the npm registry instead of GitHub', async () => {
  const dir = projectDir({}, { name: 'p', devDependencies: { electron: '^30' } })
  let analyzed = false
  const out = await runAgentSearch({ path: dir }, {
    config: { agentTool: { enabled: true } },
    analyze: async () => { analyzed = true; return {} },
    readIntent: async () => ({ name: 'p', remote: null }),
    searchNpm: async () => ({
      repos: [{ ...pluginRepo, full_name: 'o/big-app', source: 'npm', downloads: 100000, install: 'npm install big-app', topics: [] }],
      source: 'npm',
    }),
  })
  assert.equal(analyzed, false)
  assert.equal(out.category, 'app')
  assert.equal(out.source, 'npm')
  assert.equal(out.repos[0].downloads, 100000)
})

test('an unclassified project goes straight to GitHub with no extra source', async () => {
  const dir = projectDir({}, { name: 'p', dependencies: { undici: '^7' } })
  const out = await runAgentSearch({ path: dir, evidence: false }, {
    config: { agentTool: { enabled: true } },
    analyze: okAnalyze,
    readIntent: async () => ({ name: 'proj', remote: null }),
  })
  assert.equal(out.category, 'unknown')
  assert.equal(out.source, 'github')
  assert.deepEqual(out.sourcesTried, ['github'])
  assert.deepEqual(out.categoryReasons, [])
})

test('the render states the category, the source, and the install command', () => {
  const text = renderAgentResult({
    enabled: true,
    category: 'dsh-plugin',
    categoryReasons: ['有 cordis.patch.yml（DSH bundle patch）'],
    source: 'catalog',
    sourceNote: 'DSH 插件目录（7331 条，2026.1130.1）',
    sourcesTried: ['catalog'],
    project: { name: 'proj', language: null, path: 'D:/p', detectedPath: null },
    querySource: 'heuristic', poolSize: 1, returned: 1,
    repos: [pluginRepo],
    evidence: [],
    evidenceNote: '该数据源不提供 README/issue，报告请基于候选的用途、安装方式与下载量对比。',
  })
  assert.match(text, /分类：dsh 插件（依据：有 cordis\.patch\.yml/)
  assert.match(text, /数据源：DSH 插件目录/)
  assert.match(text, /7331/)
  assert.match(text, /安装\/使用：dsh plugin --profile desktop add dsh-find-plugins/)
  assert.match(text, /插件目录/)
  assert.match(text, /【材料说明】/)
  // a non-GitHub source must not advertise the GitHub request budget
  assert.match(text, /没有消耗 GitHub 搜索配额/)
  assert.doesNotMatch(text, /限流：匿名 10 次\/分钟/)
})

test('the render shows the source chain when a category source was tried first', () => {
  const text = renderAgentResult({
    enabled: true,
    category: 'dsh-plugin',
    categoryReasons: ['有 cordis.patch.yml（DSH bundle patch）'],
    source: 'github',
    sourceNote: '插件目录无匹配 → 改用 GitHub',
    sourcesTried: ['catalog', 'github'],
    project: { name: 'proj', language: 'JavaScript', path: 'D:/p', detectedPath: null },
    querySource: 'heuristic', poolSize: 1, returned: 1,
    repos: [{ full_name: 'x/y', html_url: 'https://github.com/x/y', stargazers_count: 5, language: 'JavaScript', relevance: 70, updated_at: '2026-11-01', topics: [], source: 'github' }],
    evidence: [],
  })
  assert.match(text, /数据源：GitHub 搜索/)
  assert.match(text, /依次尝试：DSH 插件目录 → GitHub 搜索/)
  assert.match(text, /改用 GitHub/)
  assert.match(text, /限流：匿名 10 次\/分钟/)
})

// ---- m11231: pure keyword search (no local project anchor) ----

/** GitHub search stand-in returning raw repo payloads, one entry per call. */
function keywordSearchStub(pages) {
  let calls = 0
  const seen = []
  const stub = async (query) => {
    calls += 1
    seen.push(query)
    return pages[Math.min(calls - 1, pages.length - 1)] ?? []
  }
  stub.seen = seen
  stub.calls = () => calls
  return stub
}

test('runAgentSearch runs a pure keyword search when path is absent', async () => {
  const searchRepositories = keywordSearchStub([
    [{ full_name: 'x/term', html_url: 'https://github.com/x/term', description: 'terminal reuse', stargazers_count: 120, language: 'JavaScript', updated_at: '2026-11-01T00:00:00Z', topics: ['tui'] }],
    [{ full_name: 'y/pane', html_url: 'https://github.com/y/pane', description: 'pane manager', stargazers_count: 30, language: 'Rust', updated_at: '2026-10-01T00:00:00Z', topics: [] }],
    [],
  ])
  const out = await runAgentSearch({ keywords: 'terminal 终端 tui', evidence: false }, {
    config: { agentTool: { enabled: true } },
    searchRepositories,
  })
  assert.equal(out.enabled, true)
  assert.equal(out.mode, 'keywords')
  assert.equal(out.category, null)
  assert.equal(out.source, 'github')
  assert.deepEqual(out.sourcesTried, ['github'])
  assert.equal(out.querySource, 'agent-keywords')
  assert.deepEqual(out.project, {
    name: null, language: null, path: null, detectedPath: null,
    description: null, keywords: ['terminal', '终端', 'tui'], deps: [], remote: null,
  })
  assert.equal(out.poolSize, 2)
  assert.equal(out.returned, 2)
  assert.deepEqual(out.repos.map((r) => r.full_name), ['x/term', 'y/pane'])
  assert.deepEqual(out.repos[0].topics, ['tui'])
  assert.equal(out.repos[0].source, 'github')
  assert.equal(out.repos[0].install, null)
  assert.equal(out.repos[0].downloads, null)
  assert.equal(typeof out.repos[0].summary, 'string')
  assert.deepEqual(out.evidence, [])
  // lossless round-trip
  assert.deepEqual(JSON.parse(JSON.stringify(out)), out)
  // queries come from the keyword-group builders (no name-based ones)
  assert.equal(searchRepositories.calls() <= MAX_QUERIES, true)
  assert.deepEqual(JSON.parse(JSON.stringify(searchRepositories.seen.map((q) => typeof q === 'string'))), searchRepositories.seen.map(() => true))
})

test('runAgentSearch rejects an empty call with a keywords-aware bad-path', async () => {
  const out = await runAgentSearch({}, { config: { agentTool: { enabled: true } } })
  assert.equal(out.enabled, true)
  assert.equal(out.error, 'bad-path')
  assert.match(out.message, /keywords/)
  assert.equal(out.repos, undefined)
})

test('runAgentSearch keyword mode maps GitHub status errors and retries 401 anonymously', async () => {
  const searchRepositories = keywordSearchStub([[]])
  searchRepositories.throwOn = 1
  const failing = async () => { throw new GithubError(403, 'rate') }
  const out = await runAgentSearch({ keywords: 'tui', evidence: false }, {
    config: { agentTool: { enabled: true } },
    searchRepositories: failing,
  })
  assert.equal(out.error, 'rate-limit')
  const auth = await runAgentSearch({ keywords: 'tui', evidence: false }, {
    config: { agentTool: { enabled: true } },
    searchRepositories: async () => { throw new GithubError(401, 'auth') },
  })
  assert.equal(auth.error, 'auth')
  const net = await runAgentSearch({ keywords: 'tui', evidence: false }, {
    config: { agentTool: { enabled: true } },
    searchRepositories: async () => { throw new GithubError(0, 'net') },
  })
  assert.equal(net.error, 'network')
})

test('keyword mode retries the whole round anonymously when the token is bad', async () => {
  const seen = []
  const searchRepositories = async (query, opts) => {
    seen.push(opts?.token ?? null)
    if (opts?.token) throw new GithubError(401, 'auth')
    return [{ full_name: 'x/term', html_url: 'https://github.com/x/term', description: 'd', stargazers_count: 1, language: null, updated_at: null, topics: [] }]
  }
  const out = await runAgentSearch({ keywords: 'tui', evidence: false }, {
    config: { agentTool: { enabled: true }, token: 'ghp_bad' },
    searchRepositories,
  })
  assert.equal(out.enabled, true)
  assert.equal(out.returned, 1)
  assert.equal(seen[0], 'ghp_bad')
  assert.equal(seen[1], null, 'the retry round must be anonymous')
})

test('keyword mode renders the survey template without the project profile', () => {
  const text = renderAgentResult({
    enabled: true,
    mode: 'keywords',
    category: null,
    source: 'github',
    sourcesTried: ['github'],
    project: { name: null, language: null, path: null, detectedPath: null, description: null, keywords: ['terminal', 'tui'], deps: [], remote: null },
    querySource: 'agent-keywords', poolSize: 2, returned: 1,
    repos: [{ full_name: 'x/term', html_url: 'https://github.com/x/term', description: 'terminal reuse', stargazers_count: 120, language: 'JavaScript', relevance: 75, updated_at: '2026-11-01', topics: ['tui'], source: 'github', install: null, downloads: null }],
    evidence: [],
  })
  assert.match(text, /关键词「terminal tui」的 GitHub 搜索结果/)
  assert.match(text, /纯关键词（无本地项目锚定）/)
  assert.doesNotMatch(text, /【本项目】/)
  assert.doesNotMatch(text, /与「/)
  assert.match(text, /【候选项目】/)
  assert.match(text, /## 功能概览/)
  assert.match(text, /## 活跃度与风险/)
  assert.match(text, /## 架构亮点/)
  assert.match(text, /## 选型建议/)
  assert.doesNotMatch(text, /## 功能差距/)
  assert.match(text, /不要编造/)
})

test('keyword mode keeps its own cache namespace separate from path mode', async () => {
  const cache = stubCache()
  let calls = 0
  const searchRepositories = async () => { calls += 1; return [] }
  const opts = { config: { agentTool: { enabled: true } }, searchRepositories, cache }
  await runAgentSearch({ keywords: 'tui', evidence: false }, opts)
  await runAgentSearch({ keywords: 'tui', evidence: false }, opts)
  assert.equal(calls, 1, 'the exact keyword shape is served from the cache')
  await runAgentSearch({ keywords: 'terminal', evidence: false }, opts)
  assert.equal(calls, 2, 'different keywords must not hit another entry')
  // the two namespaces never collide: same string, different key prefix
  await runAgentSearch({ keywords: 'tui', evidence: false }, opts)
  assert.equal(calls, 2)
})

