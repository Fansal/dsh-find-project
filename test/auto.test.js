import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildAutoReminder, registerAutoTrigger, AUTO_SOURCE } from '../auto.js'

// The trigger only fires for absolute paths, and `path.isAbsolute` is
// platform-specific: a Windows-looking path is not absolute on the Linux CI
// runners. Pick a path that is absolute wherever the suite runs.
const CWD = process.platform === 'win32' ? 'D:\\works\\my-app' : '/works/my-app'

/** Capture the pre-step handler the plugin registers. */
function harness({ enabled = true, ready = true, loadThrows = false } = {}) {
  let handler = null
  let registered = null
  const ctx = {
    on(event, fn, opts) {
      registered = { event, opts }
      handler = fn
    },
  }
  registerAutoTrigger(ctx, {
    loadConfig: async () => {
      if (loadThrows) throw new Error('boom')
      return { agentTool: { enabled } }
    },
    isReady: () => ready,
  })
  const run = async (payload, decision = { kind: 'continue', messages: [] }) => {
    let called = 0
    const out = await handler(payload, async () => {
      called += 1
      return decision
    })
    return { out, called, decision }
  }
  return { ctx, registered, run, get handler() { return handler } }
}

function payload(over = {}) {
  return {
    agent: { session: { header: { cwd: CWD } } },
    turn: 1,
    step: 1,
    signal: { aborted: false },
    ...over,
  }
}

test('buildAutoReminder names the tool, the directory and the opt-out rule', () => {
  const msg = buildAutoReminder(CWD)
  assert.equal(msg.role, 'user')
  assert.match(msg.id, /^dsh-find-auto-/)
  assert.equal(msg.source.kind, AUTO_SOURCE)
  const text = msg.content[0].text
  assert.match(text, /find_similar_repos/)
  assert.ok(text.includes(CWD))
  assert.match(text, /无关/)
  assert.match(text, /四节/)
})

test('buildAutoReminder points at a detected child project instead of the cwd (m11047)', () => {
  const child = process.platform === 'win32' ? 'D:\\works\\parent\\real-app' : '/works/parent/real-app'
  const msg = buildAutoReminder(CWD, { detectedPath: child, nameSource: 'child-pkg' })
  const text = msg.content[0].text
  assert.ok(text.includes(child))
  assert.ok(text.includes(CWD))
  assert.doesNotMatch(text, /没有识别到项目标记/)
})

test('buildAutoReminder flags a cwd without project markers (m11047)', () => {
  const msg = buildAutoReminder(CWD, { nameSource: 'basename' })
  const text = msg.content[0].text
  assert.match(text, /没有识别到项目标记/)
  assert.match(text, /path 请传那个目录/)
  assert.ok(text.includes(CWD))
})

test('buildAutoReminder stays quiet when the cwd is the project itself (m11047)', () => {
  const msg = buildAutoReminder(CWD, { nameSource: 'pkg', detectedPath: CWD })
  const text = msg.content[0].text
  assert.doesNotMatch(text, /没有识别到项目标记/)
  assert.ok(text.includes(CWD))
})

test('registerAutoTrigger hooks agent/pre-step with prepend', () => {
  const { registered } = harness()
  assert.equal(registered.event, 'agent/pre-step')
  assert.deepEqual(registered.opts, { prepend: true })
})

test('appends one reminder when the switch is on', async () => {
  const { run } = harness()
  const { out, called } = await run(payload())
  assert.equal(called, 1)
  assert.equal(out.messages.length, 1)
  assert.match(out.messages[0].id, /^dsh-find-auto-/)
  assert.equal(out.kind, 'continue')
})

test('does nothing when the switch is off', async () => {
  const { run } = harness({ enabled: false })
  const { out } = await run(payload())
  assert.deepEqual(out.messages, [])
})

test('only nudges on the first step of a turn', async () => {
  const { run } = harness()
  const { out } = await run(payload({ step: 2 }))
  assert.deepEqual(out.messages, [])
})

test('never nudges inside subagent sessions', async () => {
  const { run } = harness()
  const { out } = await run(payload({ agent: { session: { header: { cwd: CWD, origin: 'subagent' } } } }))
  assert.deepEqual(out.messages, [])
})

test('skips sessions without an absolute cwd', async () => {
  const { run } = harness()
  for (const cwd of [undefined, '', 'relative/dir']) {
    const { out } = await run(payload({ agent: { session: { header: cwd === undefined ? {} : { cwd } } } }))
    assert.deepEqual(out.messages, [], `cwd=${String(cwd)}`)
  }
})

test('does not duplicate the reminder inside one turn', async () => {
  const { run } = harness()
  const first = await run(payload())
  const again = await run(payload(), first.out)
  assert.equal(again.out.messages.length, 1)
})

test('leaves a rejected decision untouched', async () => {
  const { run } = harness()
  const { out, called } = await run(payload(), { kind: 'reject', messages: [] })
  assert.equal(called, 1)
  assert.equal(out.kind, 'reject')
  assert.deepEqual(out.messages, [])
})

test('skips an aborted signal', async () => {
  const { run } = harness()
  const { out } = await run(payload({ signal: { aborted: true } }))
  assert.deepEqual(out.messages, [])
})

test('skips while the tool is not registered', async () => {
  const { run } = harness({ ready: false })
  const { out } = await run(payload())
  assert.deepEqual(out.messages, [])
})

test('a throwing config load never breaks the step', async () => {
  const { run } = harness({ loadThrows: true })
  const { out } = await run(payload())
  assert.deepEqual(out.messages, [])
})

test('missing next() result does not throw', async () => {
  const { handler } = harness()
  const out = await handler(payload(), async () => undefined)
  assert.equal(out, undefined)
})

test('registerAutoTrigger tolerates a ctx without on()', () => {
  assert.doesNotThrow(() => registerAutoTrigger({}, { loadConfig: async () => ({}) }))
})

// ---- m11655: session budget + greeting ----

test('buildAutoReminder asks the agent to greet the user before calling (m11655)', () => {
  const text = buildAutoReminder(CWD).content[0].text
  assert.match(text, /打招呼/)
})

test('the reminder warns that Chinese keywords recall poorly (m11655)', () => {
  const text = buildAutoReminder(CWD).content[0].text
  assert.match(text, /中文/)
})

test('at most AUTO_BUDGET_PER_SESSION reminders per session (m11655)', async () => {
  const { run } = harness()
  // one stable session object across turns = one conversation
  const session = { header: { cwd: CWD } }
  const turn = (n) => payload({ turn: n, agent: { session } })
  const first = await run(turn(1))
  assert.equal(first.out.messages.length, 1)
  const second = await run(turn(2))
  assert.equal(second.out.messages.length, 1)
  const third = await run(turn(3))
  assert.deepEqual(third.out.messages, [], 'third turn must stay silent')
  const fourth = await run(turn(4))
  assert.deepEqual(fourth.out.messages, [], 'budget stays spent')
})

test('a fresh session gets its own budget (m11655)', async () => {
  const { run } = harness()
  const a = await run(payload({ agent: { session: { header: { cwd: CWD } } } }))
  const b = await run(payload({ agent: { session: { header: { cwd: CWD } } } }))
  assert.equal(a.out.messages.length, 1)
  assert.equal(b.out.messages.length, 1)
})

test('a skipped turn does not spend the budget (m11655)', async () => {
  const { run } = harness()
  const session = { header: { cwd: CWD } }
  // step 2 is skipped before the budget check — the counter must not advance
  const skipped = await run(payload({ turn: 1, step: 2, agent: { session } }))
  assert.deepEqual(skipped.out.messages, [])
  const first = await run(payload({ turn: 2, step: 1, agent: { session } }))
  assert.equal(first.out.messages.length, 1)
  const second = await run(payload({ turn: 3, step: 1, agent: { session } }))
  assert.equal(second.out.messages.length, 1)
})
