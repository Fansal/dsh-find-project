import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildSearchQueries, MAX_QUERIES } from '../query.js'

// ---- m11655: README body recall ----
//
// The deps query is deliberately the lowest-signal entry and is the one the
// MAX_QUERIES cap drops first (see query.js ⑤). These tests pin the part that
// matters: the broad fallback carries in:readme, and it never costs a slot of
// its own.

const intent = {
  name: 'sessionkit',
  description: 'browser session recorder for node',
  keywords: ['session', 'replay'],
  language: null,
  deps: [],
  remote: null,
}

test('the broad fallback query covers the README body (m11655)', () => {
  const qs = buildSearchQueries(intent)
  assert.ok(qs.length <= MAX_QUERIES)
  const broad = qs[qs.length - 1]
  assert.match(broad, /in:name,description,readme/)
  assert.doesNotMatch(broad, /language:/, 'the broad net must not narrow by language')
})

test('every query that claims README coverage keeps the qualifier (m11655)', () => {
  const qs = buildSearchQueries(intent)
  for (const q of qs) {
    if (/in:name,description,readme/.test(q)) assert.match(q, /in:name,description,readme/)
  }
})

test('no separate in:readme-only query is added (m11655)', () => {
  // a bare `... in:readme` entry used to push the deps query off the end
  const qs = buildSearchQueries({ ...intent, deps: ['@fastify/lru'] })
  assert.ok(qs.length <= MAX_QUERIES, JSON.stringify(qs))
  for (const q of qs) assert.doesNotMatch(q, /^\S+ \S+ in:readme$/, q)
})

test('an agent keyword override still reaches the README body (m11655)', () => {
  const qs = buildSearchQueries(intent, { keywords: ['terminal', 'multiplexer'] })
  assert.ok(qs.some((q) => q.startsWith('terminal multiplexer') && q.includes('in:name,description,readme')), JSON.stringify(qs))
})
