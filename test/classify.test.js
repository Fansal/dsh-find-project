import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CATEGORIES, classifyProject, planSources } from '../classify.js'

// m09862: classification picks the DATA SOURCE, so the tests pin the exact
// markers that reroute a search — and, just as important, that an ordinary
// project is NOT rerouted.

function makeProject(files = {}, pkg = null) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-find-classify-'))
  if (pkg) writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg), 'utf-8')
  for (const [rel, body] of Object.entries(files)) {
    const target = join(dir, rel)
    mkdirSync(join(target, '..'), { recursive: true })
    writeFileSync(target, body, 'utf-8')
  }
  return dir
}

test('CATEGORIES lists the four routing buckets', () => {
  assert.deepEqual([...CATEGORIES], ['dsh-plugin', 'skill', 'app', 'unknown'])
})

test('a cordis.patch.yml plugin is classified as a dsh plugin', () => {
  const dir = makeProject({ 'cordis.patch.yml': 'id: x\n' }, { name: 'p', version: '0.1.0' })
  const out = classifyProject(dir)
  assert.equal(out.category, 'dsh-plugin')
  assert.ok(out.reasons.some((r) => r.includes('cordis.patch.yml')))
  assert.ok(out.confidence > 0)
})

test('a dsh block in package.json is classified as a dsh plugin', () => {
  const dir = makeProject({}, { name: 'p', dsh: { bundle: { patch: './cordis.patch.yml' } } })
  const out = classifyProject(dir)
  assert.equal(out.category, 'dsh-plugin')
  assert.ok(out.reasons.some((r) => r.includes('dsh 字段')))
})

test('a @deepseek-ai dependency is a dsh plugin signal', () => {
  const dir = makeProject({}, { name: 'p', dependencies: { '@deepseek-ai/dsh-tools': '^0.2.0' } })
  const out = classifyProject(dir)
  assert.equal(out.category, 'dsh-plugin')
  assert.ok(out.reasons.some((r) => r.includes('DSH 运行时')))
})

test('a lone dsh keyword is below the floor and stays unknown', () => {
  // one weak marker (score 1) must not reroute the search: a repo that merely
  // mentions "dsh" is still an ordinary project
  const dir = makeProject({}, { name: 'p', keywords: ['dsh'] })
  const out = classifyProject(dir)
  assert.equal(out.category, 'unknown')
  assert.deepEqual(out.reasons, [])
  assert.equal(out.confidence, 0)
})

test('a SKILL.md directory is classified as a skill', () => {
  const dir = makeProject({ 'SKILL.md': '# skill\n' })
  const out = classifyProject(dir)
  assert.equal(out.category, 'skill')
  assert.ok(out.reasons.some((r) => r.includes('SKILL.md')))
})

test('a skills/ directory is a skill signal', () => {
  const dir = makeProject({ 'skills/find/SKILL.md': '# s\n' })
  const out = classifyProject(dir)
  assert.equal(out.category, 'skill')
})

test('an electron app is classified as an app', () => {
  const dir = makeProject({}, { name: 'p', devDependencies: { electron: '^30.0.0' } })
  const out = classifyProject(dir)
  assert.equal(out.category, 'app')
  assert.ok(out.reasons.some((r) => r.includes('应用依赖')))
})

test('a package with bin plus an app shell is classified as an app', () => {
  const dir = makeProject({ 'index.html': '<html></html>' }, { name: 'p', bin: { p: './cli.js' } })
  const out = classifyProject(dir)
  assert.equal(out.category, 'app')
})

test('a plain library is unknown and keeps no reasons', () => {
  const dir = makeProject({}, { name: 'p', description: 'a parser', dependencies: { undici: '^7.0.0' } })
  const out = classifyProject(dir)
  assert.equal(out.category, 'unknown')
  assert.deepEqual(out.reasons, [])
})

test('on a tie the dsh plugin marker wins over the app marker', () => {
  // cordis.patch.yml (3) vs electron (3): equal evidence, so precedence decides
  // — the catalog is the better source for something that IS a dsh plugin.
  const dir = makeProject({ 'cordis.patch.yml': 'id: x\n' }, { name: 'p', devDependencies: { electron: '^30' } })
  const out = classifyProject(dir)
  assert.equal(out.scores['dsh-plugin'], 3)
  assert.equal(out.scores.app, 3)
  assert.equal(out.category, 'dsh-plugin')
})

test('a missing directory does not throw and classifies as unknown', () => {
  const out = classifyProject(join(tmpdir(), 'dsh-find-does-not-exist-xyz'))
  assert.equal(out.category, 'unknown')
})

test('planSources routes each category to its own source, GitHub last', () => {
  assert.deepEqual(planSources('dsh-plugin'), ['catalog', 'github'])
  assert.deepEqual(planSources('app'), ['npm', 'github'])
  // m10364: the catalog carries 221 skill entries, so skills go there first
  // (skills.sh itself has no public API — 401/404 as of 2026-11).
  assert.deepEqual(planSources('skill'), ['catalog', 'github'])
  assert.deepEqual(planSources('unknown'), ['github'])
  assert.deepEqual(planSources('nonsense'), ['github'])
})
