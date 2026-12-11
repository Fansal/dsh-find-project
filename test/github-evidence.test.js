import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fetchRepoDependencies, fetchRepoTopLevel } from '../github.js'

// ---- m11655: dependency / top-level fetchers (token-tier evidence) ----

test('fetchRepoDependencies returns dependency names from raw package.json', async () => {
  let seenAccept = ''
  const fetchImpl = async (url, init) => {
    seenAccept = init.headers.Accept
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ dependencies: { undici: '^7.0.0', '@scope/pkg': '1.2.3' }, devDependencies: { eslint: '9' } }),
    }
  }
  const deps = await fetchRepoDependencies('a/b', { fetchImpl })
  assert.deepEqual(deps, ['undici', '@scope/pkg'])
  assert.equal(seenAccept, 'application/vnd.github.raw')
})

test('fetchRepoDependencies returns [] on a non-JSON manifest or one without deps', async () => {
  const notJson = async () => ({ ok: true, status: 200, text: async () => '<html>' })
  assert.deepEqual(await fetchRepoDependencies('a/b', { fetchImpl: notJson }), [])
  const noDeps = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ name: 'x' }) })
  assert.deepEqual(await fetchRepoDependencies('a/b', { fetchImpl: noDeps }), [])
})

test('fetchRepoTopLevel lists directories first and caps at 15 entries', async () => {
  const entries = [{ name: 'z.txt', type: 'file' }, { name: 'src', type: 'dir' }]
  for (let i = 0; i < 20; i += 1) entries.push({ name: `f${String(i).padStart(2, '0')}.js`, type: 'file' })
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => entries })
  const top = await fetchRepoTopLevel('a/b', { fetchImpl })
  assert.equal(top.length, 15)
  assert.equal(top[0], 'src', 'directories sort before loose files')
})

test('fetchRepoTopLevel tolerates a non-array payload', async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ message: 'not found' }) })
  assert.deepEqual(await fetchRepoTopLevel('a/b', { fetchImpl }), [])
})
