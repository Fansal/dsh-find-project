// m12714: the settings form carries its own copy of the weight defaults so the
// "restore default weights" button can work without importing server code into
// the client bundle. This test fails the day the two tables drift apart.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { DEFAULT_WEIGHTS } from '../score.js'

const here = dirname(fileURLToPath(import.meta.url))
const clientSrc = readFileSync(join(here, '..', 'client.js'), 'utf8')

function clientWeightDefaults() {
  const start = clientSrc.indexOf('const WEIGHT_DEFAULTS = {')
  assert.ok(start > 0, 'WEIGHT_DEFAULTS table not found in client.js')
  const end = clientSrc.indexOf('}', start)
  const body = clientSrc.slice(start, end)
  const out = {}
  for (const m of body.matchAll(/'scoring\.weights\.(\w+)':\s*(\d+)/g)) out[m[1]] = Number(m[2])
  return out
}

test('client WEIGHT_DEFAULTS matches DEFAULT_WEIGHTS in score.js', () => {
  assert.deepEqual(clientWeightDefaults(), { ...DEFAULT_WEIGHTS })
})

test('every weight field in the settings form has a default', () => {
  const defaults = clientWeightDefaults()
  const formKeys = [...clientSrc.matchAll(/key: 'scoring\.weights\.(\w+)'/g)].map((m) => m[1])
  assert.ok(formKeys.length > 0, 'no weight fields found in CONFIG_SECTIONS')
  for (const k of formKeys) assert.ok(k in defaults, `missing default for scoring.weights.${k}`)
})
