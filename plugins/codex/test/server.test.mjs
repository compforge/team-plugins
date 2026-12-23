import test from 'node:test'
import { execSync } from 'node:child_process'
import { listenMcp } from '@compforge/teamwork-acp'
import { nativeMembers } from '../dist/native.js'
import { connect as socketConnect } from 'node:net'
import { setImmediate as tick } from 'node:timers/promises'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { PlaybookRun, loadPlaybook, summarize } from '@compforge/teamwork'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

function writer(dir, name, topic) {
  mkdirSync(join(dir, 'tools'), { recursive: true })
  writeFileSync(
    join(dir, 'tools', name + '.md'),
    `---\nname: ${name}\ndescription: test\noperation: write\ntopic: ${topic}\ninput: {type: object, required: [text]}\n---\nTest tool`,
  )
}

async function connect(t, id = 'first', acp = false, mode = 'full', existingHome) {
  const cwd = existingHome ?? mkdtempSync(join(tmpdir(), 'tw-codex-'))
  if (!existingHome)
    cpSync('examples/patch-review', join(cwd, '.agents/playbooks/patch-review'), { recursive: true })
  const plugin = resolve('dist/codex/plugins/teamwork')
  const config = JSON.parse(readFileSync(join(plugin, '.mcp.json'), 'utf8')).mcpServers.teamwork_leader
  const client = new Client({ name: 'codex-test', version: '1.0.0' })
  const env = {
    HOME: cwd,
    TEAMWORK_OBSERVATION: mode,
    PATH: process.env.PATH,
  }
  if (acp) {
    mkdirSync(join(cwd, '.teamwork'))
    writeFileSync(
      join(cwd, '.teamwork/config.json'),
      JSON.stringify({
        harnesses: { script: [process.execPath, fileURLToPath(new URL('member.mjs', import.meta.url))] },
        roles: {
          'patch-review/developer': { harness: 'script' },
          'patch-review/reviewer': { harness: 'script' },
        },
      }),
    )
  }
  await client.connect(new StdioClientTransport({ ...config, cwd: plugin, env }))
  t.after(async () => {
    await client.close()
    if (!existingHome) rmSync(cwd, { recursive: true, force: true })
  })
  async function call(name, args = {}, threadId = id, signal) {
    const result = await client.callTool({ name, arguments: args, _meta: { threadId } }, { signal })
    if (result.isError) throw new Error(result.content[0].text)
    return JSON.parse(result.content[0].text)
  }
  return {
    call,
    close: () => client.close(),
    activate: { name: 'patch-review', goal: 'Export data', cwd },
  }
}

test('Codex activates one layered Playbook by name and reports the files in use', async (t) => {
  const { call, activate } = await connect(t)
  const cwd = join(activate.cwd, 'project')
  const project = join(cwd, '.agents/playbooks/patch-review')
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, 'config.json'), '{"maxGoals":2}')
  const { entries, errors } = await call('playbook_list', { cwd })
  assert.deepEqual(errors, [])
  assert.equal(entries.length, 1)
  assert.deepEqual(
    entries[0].layers.map((layer) => layer.source),
    ['project', 'user'],
  )
  const args = { ...activate, cwd }
  await assert.rejects(call('playbook_activate', { ...args, source: 'user' }), /source/)
  const { instructions } = await call('playbook_activate', args)
  assert.match(instructions, /maxGoals=2/)
  for (const layer of entries[0].layers) assert.ok(instructions.includes(layer.directory))
  await call('playbook_exit')
  const log = join(activate.cwd, '.teamwork/sessions/codex/first/events.jsonl')
  const { files } = JSON.parse(readFileSync(log, 'utf8').split('\n')[0])
  assert.deepEqual(
    files.find((f) => f.path === 'config.json'),
    {
      path: 'config.json',
      source: 'project',
      layer: 0,
    },
  )
  assert.deepEqual(
    files.find((f) => f.path === 'PLAYBOOK.md'),
    {
      path: 'PLAYBOOK.md',
      source: 'user',
      layer: 1,
    },
  )
})

test('A clipped activation can recover full layered instructions without changing the Board', async (t) => {
  const { call, activate } = await connect(t)
  const cwd = join(activate.cwd, 'project')
  const authority = join(cwd, '.agents/playbooks/patch-review/authority')
  mkdirSync(authority, { recursive: true })
  writeFileSync(join(authority, 'consult.md'), 'Ask before publishing.')
  const manifest = join(activate.cwd, '.agents/playbooks/patch-review/PLAYBOOK.md')
  const policy = 'Check the evidence. '.repeat(500) + 'Report outstanding risks.'
  writeFileSync(manifest, readFileSync(manifest, 'utf8').replace('---\n', '---\nextra: true\n') + policy)

  const opened = await call('playbook_activate', { ...activate, cwd, goal: 'Export data. '.repeat(50) })
  const preview = JSON.stringify(opened).slice(0, 400)
  assert.match(preview, /full instructions before choosing tasks or roles/)
  assert.doesNotMatch(preview, /Report outstanding risks/)
  assert.match(opened.warnings[0], /unknown field extra/)
  const history = await call('board_history')
  const status = await call('playbook_status')
  assert.equal(status.instructions, undefined)
  const recovered = await call('playbook_status', { includeInstructions: true })
  assert.deepEqual(recovered, { ...status, instructions: opened.instructions })
  assert.match(recovered.instructions, /Ask before publishing/)
  assert.ok(recovered.instructions.endsWith(policy))
  assert.deepEqual(await call('board_history'), history)
})

test(
  'Codex isolates simultaneous threads and rejects unbound tool calls',
  { timeout: 15000 },
  async (t) => {
    const { call, activate } = await connect(t)
    const { entries } = await call('playbook_list', { cwd: activate.cwd })
    assert.equal(entries[0].name, activate.name)
    await assert.rejects(call('board_list'), /No active Playbook/)
    await assert.rejects(call('playbook_activate', activate, ''), /threadId/)
    const first = await call('playbook_activate', activate)
    assert.equal(first.playbook, activate.name)
    assert.equal((await call('playbook_status')).playbook, activate.name)
    assert.match(first.instructions, /playbook_wait/)
    await assert.rejects(call('playbook_status', {}, 'other'), /No active Playbook/)
    const second = await call('playbook_activate', activate, 'other')
    assert.notEqual(first.activation, second.activation)
    const child = await connect(t, 'developer')
    assert.deepEqual(first.native, [])
    assert.deepEqual(
      (await call('board_members')).members.map((m) => m.id),
      ['main'],
    )
    const [initial] = (await call('board_goals')).goals
    assert.equal(initial.text, activate.goal)
    const dates = await call('board_add_goal', { text: 'Check dates' })
    assert.equal(dates.text, 'Check dates')
    assert.equal(new Date(dates.createdAt).toISOString(), dates.createdAt)
    assert.deepEqual(
      (await call('board_goals', {}, 'other')).goals.map((g) => g.text),
      [activate.goal],
    )
    assert.deepEqual((await call('playbook_wait', { seconds: 0 })).notices, [])
    const assignment = await call('playbook_delegate', {
      role: 'developer',
      name: 'developer',
      task: 'Fix export',
    })
    await child.call('playbook_join', { invitation: assignment.native[0].invitation })
    const joined = (await child.call('board_members')).members
    assert.deepEqual(
      joined.map((m) => m.id),
      ['main', 'developer'],
    )
    assert.ok(joined[0].joinedAt)
    assert.equal(joined[0].role, 'leader')
    assert.equal(joined[1].lastWakeAt, undefined)
    assert.deepEqual(await child.call('board_goals'), { goals: [initial, dates] })
    await assert.rejects(child.call('board_add_goal', { text: 'forged' }), /No active Playbook/)
    await assert.rejects(child.call('board_complete_goal', initial), /No active Playbook/)
    assert.deepEqual(await call('board_complete_goal', initial), initial)
    assert.deepEqual(await child.call('board_goals'), { goals: [dates] })
    const { operations } = await child.call('board_history')
    assert.deepEqual(operations.find((op) => op.action === 'complete').detail, initial)
    assert.ok(operations.some((op) => op.identity === joined[1].identity && op.action === 'join'))
    await assert.rejects(child.call('board_history', { after: -1 }))
    await child.call('playbook_next')
    assert.ok((await call('board_members')).members[1].lastWakeAt)
    await child.call('playbook_call', {
      name: 'submit-change',
      input: { text: 'only in the first thread' },
    })
    // This subscription fired before the Leader started waiting.
    const pending = await call('playbook_wait')
    assert.deepEqual(
      pending.native.filter((m) => m.invitation).map((m) => m.role),
      ['reviewer'],
    )
    assert.equal((await call('board_list', { topic: 'changes.ready' })).messages.length, 1)
    assert.deepEqual((await call('board_list', { topic: 'changes.ready' }, 'other')).messages, [])
    assert.equal((await call('playbook_status')).members[2].running, true)
    assert.deepEqual(
      (await call('playbook_status', {}, 'other')).members.map((m) => m.id),
      ['main'],
    )
    await assert.rejects(
      call('playbook_call', { name: 'approve', input: { text: 'forged' } }),
      /cannot write/,
    )
    await assert.rejects(call('playbook_activate', activate), /Exit the active/)
    await call('playbook_exit')
    await assert.rejects(call('board_list'), /No active Playbook/)
    assert.equal((await call('playbook_status', {}, 'other')).activation, second.activation)
    assert.deepEqual((await call('playbook_wait', {}, 'other')).notices, [])
    await call('playbook_exit', {}, 'other')
  },
)

test(
  'Bundled Codex MCP waits for a member question and two subscription-driven review rounds',
  { timeout: 30000 },
  async (t) => {
    const { call, activate } = await connect(t, 'first', true)
    await call('playbook_activate', activate)
    await call('playbook_delegate', { role: 'developer', name: 'developer', task: 'Add export' })
    const blocked = await call('playbook_wait')
    assert.match(blocked.notices.join(' '), /Which format/, JSON.stringify(blocked))
    const questionId = Object.keys(blocked.questions)[0]
    await call('playbook_answer', { questionId, answer: 'CSV' })
    const idle = await call('playbook_wait')
    assert.match(idle.notices.join(' '), /idle/, JSON.stringify(idle))
    assert.deepEqual(
      idle.members.slice(1).map((m) => m.lastResult),
      ['developer 2', 'reviewer 2'],
    )
    const reviews = await call('board_search', { query: 'reviews.' })
    assert.deepEqual(reviews.messages.map((m) => m.topic).sort(), [
      'reviews.approved',
      'reviews.changes_requested',
    ])
    await call('playbook_exit')
    await call('playbook_activate', activate)
    assert.deepEqual((await call('board_search', { query: 'reviews.' })).messages, reviews.messages)
    await assert.rejects(call('playbook_answer', { questionId, answer: 'stale' }), /Unknown/)
    await call('playbook_exit')
  },
)

test(
  'A timed wait leaves the assignment running and exit releases a pending wait',
  { timeout: 20000 },
  async (t) => {
    const { call, activate } = await connect(t, 'first', true)
    const first = await call('playbook_activate', activate)
    await call('playbook_delegate', {
      role: 'developer',
      name: 'developer',
      task: 'wait for interruption',
    })
    const pending = await call('playbook_wait', { seconds: 1 })
    assert.equal(pending.members[1].running, true, JSON.stringify(pending))
    assert.deepEqual(pending.notices, [])
    const timeout = await call('playbook_wait', { seconds: 1 })
    assert.equal(timeout.unchanged, true)
    assert.equal(timeout.busy, true)
    assert.equal(timeout.members, undefined)
    assert.deepEqual(timeout.notices, [])
    assert.equal((await call('playbook_status')).members[1].running, true)
    const interrupted = assert.rejects(call('playbook_wait'), /Playbook exited/)
    const exiting = await call('playbook_exit')
    assert.equal(exiting.closed, first.activation)
    await interrupted
    await assert.rejects(call('playbook_status'), /No active Playbook/)
  },
)

test(
  'Cancelling a pending wait leaves a later notice for the next live wait',
  { timeout: 10000 },
  async (t) => {
    const { call, activate } = await connect(t)
    const { call: child } = await connect(t, 'child')
    await call('playbook_activate', activate)
    const { native } = await call('playbook_delegate', { role: 'developer', name: 'api', task: 'Build' })
    await child('playbook_join', { invitation: native[0].invitation })
    await child('playbook_next')
    const controller = new AbortController()
    const waiting = assert.rejects(call('playbook_wait', {}, undefined, controller.signal), /abort/i)
    await assert.rejects(call('playbook_wait', { seconds: 0 }), /already pending/)
    controller.abort()
    await waiting
    await call('playbook_status')
    const { questionId } = await child('playbook_ask', { question: 'Which target?' })
    const notice = await call('playbook_wait')
    assert.ok(notice.questions[questionId])
    assert.match(notice.notices.join(' '), /Which target/)
    assert.deepEqual((await call('playbook_wait', { seconds: 0 })).notices, [])
    await call('playbook_exit')
  },
)

test(
  'Native children share the activation Board with the Leader across plugin processes',
  { timeout: 15000 },
  async (t) => {
    const { call, activate } = await connect(t, 'root')
    const { call: dev } = await connect(t, 'child-1')
    const { call: review } = await connect(t, 'child-2')
    const definition = join(activate.cwd, '.agents/playbooks/patch-review/PLAYBOOK.md')
    writeFileSync(
      definition,
      readFileSync(definition, 'utf8').replace(
        'roles: [developer, reviewer]',
        'roles: [developer, reviewer]\nsubscribe: [reviews.approved]',
      ),
    )
    writer(join(activate.cwd, '.agents/playbooks/patch-review'), 'scope', 'changes.scope')
    await call('playbook_activate', activate)
    const { native } = await call('playbook_delegate', {
      role: 'developer',
      name: 'developer',
      task: 'Fix export',
    })
    assert.deepEqual(
      native.map((m) => m.role),
      ['developer'],
    )
    const developer = { invitation: native[0].invitation }
    await assert.rejects(call('playbook_join', developer), /already bound/)
    const joined = await dev('playbook_join', developer)
    assert.match(joined.instructions, /You are developer.*Export data/)
    await assert.rejects(call('playbook_join', developer, 'intruder'), /already claimed/)
    await assert.rejects(
      dev('playbook_delegate', { role: 'reviewer', name: 'reviewer', task: 'wrong' }),
      /No active Playbook/,
    )
    await assert.rejects(
      dev('playbook_call', { name: 'approve', input: { text: 'wrong' } }),
      /cannot write/,
    )
    await call('playbook_call', { name: 'scope', input: { text: 'CSV only' } })
    assert.equal((await dev('board_search', { query: 'CSV' })).messages[0].sender, 'main')
    const work = await dev('playbook_next')
    assert.match(work.input, /Fix export/)
    const { questionId } = await dev('playbook_ask', { question: 'Which delimiter?' })
    assert.ok((await call('playbook_wait')).questions[questionId])
    await call('playbook_answer', { questionId, answer: 'comma' })
    const answer = await dev('playbook_next', { batch: work.batch, result: 'asked' })
    assert.match(answer.input, /comma/)
    await assert.rejects(
      dev('playbook_next', { batch: work.batch, result: 'duplicate' }),
      /current batch/,
    )
    const waiting = call('playbook_wait')
    await dev('playbook_call', { name: 'submit-change', input: { text: 'patch A' } })
    const request = await waiting
    const reviewer = { invitation: request.native.find((m) => m.role === 'reviewer').invitation }
    assert.equal((await review('playbook_join', reviewer)).role, 'reviewer')
    const first = await review('playbook_next')
    assert.match(first.input, /changes.ready/)
    assert.deepEqual(await dev('playbook_next', { batch: answer.batch, result: 'A' }), { idle: true })
    const revision = call('playbook_wait')
    await review('playbook_call', { name: 'request-changes', input: { text: 'test A' } })
    const wake = await revision
    const resume = { role: 'developer', thread: 'child-1', state: 'idle' }
    assert.deepEqual(
      wake.native.find((m) => m.role === 'developer'),
      resume,
    )
    const unchanged = await call('playbook_wait', { seconds: 0 })
    assert.equal(unchanged.unchanged, true)
    assert.deepEqual(unchanged.native, [resume])
    const fix = await dev('playbook_next')
    assert.match(fix.input, /reviews.changes_requested/)
    assert.ok((await review('playbook_next', { batch: first.batch, result: 'changes requested' })).idle)
    await dev('playbook_call', { name: 'submit-change', input: { text: 'patch B' } })
    const recheck = await call('playbook_wait')
    assert.deepEqual(
      recheck.native.find((m) => m.role === 'reviewer'),
      {
        role: 'reviewer',
        thread: 'child-2',
        state: 'idle',
      },
    )
    const second = await review('playbook_next')
    assert.match(second.input, /changes.ready/)
    await review('playbook_call', { name: 'approve', input: { text: 'B' } })
    assert.match((await call('playbook_wait')).notices.join(' '), /reviews.approved/)
    const settled = await Promise.all([
      dev('playbook_next', { batch: fix.batch, result: 'B' }),
      review('playbook_next', { batch: second.batch, result: 'approved B' }),
    ])
    assert.ok(settled.every((s) => s.idle))
    assert.deepEqual(
      (await call('playbook_status')).members.slice(1).map((m) => m.lastResult),
      ['B', 'approved B'],
    )
    const changes = await call('board_list', { topic: 'changes.ready' })
    const roster = async () =>
      (await call('board_members')).members.map(({ identity, joinedAt, lastWakeAt }) => ({
        identity,
        joinedAt,
        lastWakeAt,
      }))
    const joinedMembers = await roster()
    await call('playbook_exit')
    await assert.rejects(review('board_list', { topic: 'changes.ready' }))
    const reopened = await call('playbook_activate', activate)
    assert.deepEqual(reopened.native, [])
    assert.deepEqual((await call('board_list', { topic: 'changes.ready' })).messages, changes.messages)
    assert.deepEqual(await roster(), joinedMembers)
    assert.deepEqual((await call('playbook_wait', { seconds: 0 })).notices, [])
    await assert.rejects(call('playbook_join', reviewer, 'late'))
    await call('playbook_exit')
    const lines = readFileSync(join(activate.cwd, '.teamwork/sessions/codex/root/events.jsonl'), 'utf8')
    assert.ok(!lines.includes(developer.invitation) && !lines.includes(reviewer.invitation))
    const events = lines
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    const [original, fresh] = summarize(events)
    assert.equal(original.posts, 5)
    assert.equal(fresh.posts, 0)
    assert.equal(original.openQuestions, 0)
    assert.deepEqual(original.bySource, { assignment: 1, answer: 1, subscription: 3 })
    assert.equal(original.roles.find((r) => r.id === 'developer').session, 'child-1')
    assert.deepEqual(
      original.batches.map((b) => b.batchId),
      [work.batch, answer.batch, first.batch, fix.batch, second.batch],
    )
    assert.ok(original.batches.every((b) => b.received && b.outcome === 'completed'))
    const patch = events.find((e) => e.type === 'board.published' && e.input.text === 'patch A')
    assert.equal(patch.batchId, answer.batch)
    assert.equal(original.batches[2].triggers[0].postId, patch.postId)
    assert.equal(events.filter((e) => e.type === 'member.completed').length, 5)
  },
)

test('Only a successful child tool receives a current answer and leaves new work queued', async (t) => {
  const { call, activate } = await connect(t)
  const { call: child } = await connect(t, 'child')
  await call('playbook_activate', activate)
  const assign = (task) => call('playbook_delegate', { role: 'developer', name: 'api', task })
  const { native } = await assign('Build export')
  await child('playbook_join', { invitation: native[0].invitation })
  const { batch } = await child('playbook_next')
  const { questionId } = await child('playbook_ask', { question: 'Which format?' })
  await assign('Check dates')
  await call('playbook_answer', { questionId, answer: 'CSV' })
  assert.equal((await call('board_members')).updates, undefined)
  await assert.rejects(child('playbook_progress', { batch: 'wrong' }))
  const { updates } = await child('playbook_progress', { batch })
  assert.deepEqual(updates, { batch, messages: ['Leader answer to "Which format?": CSV'] })
  assert.equal((await child('board_members')).updates, undefined)
  const next = await child('playbook_next', { batch, result: 'Done' })
  assert.notEqual(next.batch, batch)
  assert.equal(next.input, 'Leader assignment: Check dates')
  assert.deepEqual(await child('playbook_next', { batch: next.batch, result: 'Checked' }), {
    idle: true,
  })
  await call('playbook_exit')
})

test(
  'Pickup requires receipt and only explicit progress extends a received batch',
  { timeout: 10000 },
  async (t) => {
    const playbook = await loadPlaybook({
      source: 'project',
      name: 'patch-review',
      directory: 'examples/patch-review',
    })
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.now() })
    const events = []
    const home = mkdtempSync(join(tmpdir(), 'tw-native-'))
    const previous = process.env.HOME
    process.env.HOME = home
    let run, native
    t.after(async () => {
      try {
        run?.close()
      } finally {
        if (previous === undefined) delete process.env.HOME
        else process.env.HOME = previous
        await native?.close()
        rmSync(home, { recursive: true, force: true })
      }
    })
    const host = {
      run: (role, input, signal, batch, id) => native.dispatch(id, input, batch),
      notify() {},
      log() {},
      observe(e) {
        events.push(e)
      },
    }
    run = new PlaybookRun(playbook, 'Goal', host, { harness: 'codex', session: 'root' })
    const endpoint = await listenMcp((socket) => native.accept(socket))
    native = nativeMembers(
      endpoint,
      run,
      'root',
      () => '',
      () => {},
      new Map(),
    )
    const joinMember = async (threadId, invitation) => {
      const socket = socketConnect(join(tmpdir(), invitation.split('.')[0], 'mcp'))
      const client = new Client({ name: 'test', version: '1' })
      await client.connect(new StdioServerTransport(socket, socket))
      const call = (name, args = {}) => client.callTool({ name, arguments: args, _meta: { threadId } })
      const result = await call('playbook_join', { invitation })
      assert.ok(!result.isError)
      return call
    }
    const advance = async (ms) => {
      t.mock.timers.tick(ms)
      await tick()
    }
    const state = () => run.status().members[1]
    run.delegate('developer', 'a', 'developer')
    await tick()
    const old = await joinMember('one', native.bindings()[0].invitation)
    await advance(89_999)
    assert.ok((await old('playbook_progress', { batch: state().batchId })).isError)
    await advance(1)
    assert.equal(state().fault.reason, 'pickup-timeout')
    assert.equal(state().running, false)
    native.recover('developer', state().fault.id)
    run.delegate('developer', 'b', 'developer')
    await tick()
    const active = await joinMember('two', native.bindings()[0].invitation)
    await advance(89_999)
    const { batch } = JSON.parse((await active('playbook_next')).content[0].text)
    await advance(630_000)
    const inspect = async () => JSON.parse((await active('board_members')).content[0].text)
    assert.match((await inspect()).reminder, /playbook_progress/)
    assert.equal((await inspect()).reminder, undefined)
    await advance(1_169_999)
    assert.ok(!(await active('playbook_progress', { batch })).isError)
    await advance(1_799_999)
    assert.ok(state().running)
    assert.ok(!(await active('playbook_next')).isError)
    await advance(1)
    assert.equal(state().fault.reason, 'stalled')
    native.recover('developer', state().fault.id)
    for (const call of [old, active]) {
      assert.ok(
        (await call('playbook_call', { name: 'submit-change', input: { text: 'stale' } })).isError,
      )
      assert.ok((await call('playbook_ask', { question: 'late' })).isError)
      assert.ok((await call('playbook_next', { batch, result: 'late' })).isError)
      assert.ok((await call('playbook_progress', { batch })).isError)
    }
    assert.equal(run.board.list('main').messages.length, 0)
    assert.deepEqual(
      events.filter((e) => e.type === 'member.faulted').map((e) => e.reason),
      ['pickup-timeout', 'stalled'],
    )
    assert.equal(events.filter((e) => e.type === 'member.received').length, 1)
    assert.equal(events.filter((e) => e.type === 'member.progress').length, 1)
  },
)

test('Progress is scoped to the bound author and cannot dispatch a native child', async (t) => {
  const { call, activate } = await connect(t)
  await call('playbook_activate', activate)
  const { post } = await call('playbook_progress', { text: 'Checking requirements' })
  assert.equal(post.sender, 'main')
  assert.equal(post.role, 'leader')
  assert.equal(post.kind, 'progress')
  assert.equal(new Date(post.createdAt).toISOString(), post.createdAt)
  await assert.rejects(call('playbook_progress'))
  await assert.rejects(call('playbook_progress', { batch: 'other', text: 'forged' }))
  assert.deepEqual((await call('playbook_status')).native, [])
  const { native } = await call('playbook_delegate', { role: 'developer', name: 'api', task: 'Build' })
  const child = await connect(t, 'child')
  await child.call('playbook_join', { invitation: native[0].invitation })
  const { batch } = await child.call('playbook_next')
  await assert.rejects(child.call('playbook_progress', { text: 'no batch' }))
  await assert.rejects(
    child.call('playbook_resolve_loop', { id: 'held', action: 'stop' }),
    /No active Playbook/,
  )
  await assert.rejects(call('playbook_resolve_loop', { id: 'missing', action: 'resume' }))
  assert.deepEqual(await child.call('playbook_progress', { batch }), { batch })
  const report = await child.call('playbook_progress', { batch, text: 'Checking implementation' })
  assert.equal(report.post.sender, 'developer@api')
  assert.equal(report.post.role, 'developer')
  const filters = { sender: 'developer@api', kind: 'progress' }
  const { messages } = await call('board_list', filters)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].id, report.post.id)
  assert.match(messages[0].preview, /Checking implementation/)
  assert.ok(!('input' in messages[0]))
  assert.deepEqual(
    (await child.call('board_search', { role: 'developer', query: 'Checking' })).messages,
    messages,
  )
  assert.deepEqual(await call('board_read', { id: messages[0].id }), report.post)
  assert.deepEqual((await call('board_list', { kind: 'collaboration' })).messages, [])
  const status = await call('playbook_wait', { seconds: 0 })
  assert.deepEqual(status.notices, [])
  assert.deepEqual(
    status.native.map((m) => m.role),
    ['developer@api'],
  )
  assert.ok(status.members[1].lastProgressAt)
  await call('playbook_exit')
})

test('Board tools page through matching progress and read full evidence beyond the preview', async (t) => {
  const { call, activate } = await connect(t)
  await call('playbook_activate', activate)
  const { post: first } = await call('playbook_progress', { text: 'Checkpoint one' })
  await call('playbook_progress', { text: 'Unrelated update' })
  const { post: last } = await call('playbook_progress', { text: 'x'.repeat(9000) + 'Checkpoint two' })
  const filters = { query: 'checkpoint', sender: 'main', role: 'leader', limit: 1 }
  const recent = await call('board_search', filters)
  assert.deepEqual(
    recent.messages.map((m) => m.id),
    [last.id],
  )
  assert.doesNotMatch(recent.messages[0].preview, /Checkpoint two/)
  assert.deepEqual(await call('board_read', { id: last.id }), last)
  const older = await call('board_search', { ...filters, before: recent.before })
  assert.deepEqual(
    older.messages.map((m) => m.id),
    [first.id],
  )
  assert.equal(older.after, first.id)
  const newer = await call('board_search', { ...filters, after: older.after })
  assert.deepEqual(newer.messages, recent.messages)
  await assert.rejects(call('board_list', { before: last.id, after: first.id }))
  await assert.rejects(call('board_list', { limit: 51 }))
  await assert.rejects(call('board_list', { member: 'main' }))
  await call('playbook_exit')
})

test('Leader frees a goal slot explicitly before adding another', async (t) => {
  const { call, activate } = await connect(t)
  writeFileSync(join(activate.cwd, '.agents/playbooks/patch-review/config.json'), '{"maxGoals":1}')
  await call('playbook_activate', activate)
  assert.equal((await call('playbook_status')).maxGoals, 1)
  const [goal] = (await call('board_goals')).goals
  await assert.rejects(call('board_add_goal', { text: 'extra' }), /GOAL_QUOTA_EXCEEDED.*maxGoals=1/)
  assert.deepEqual((await call('board_goals')).goals, [goal])
  await call('board_complete_goal', goal)
  const next = await call('board_add_goal', { text: 'next' })
  await assert.rejects(call('board_complete_goal', goal), /UNKNOWN_GOAL/)
  assert.deepEqual((await call('board_goals')).goals, [next])
  await call('playbook_exit')
})

test('Zero slots keep role work, evidence and notifications in the Leader thread', async (t) => {
  const { call, activate } = await connect(t)
  const dir = join(activate.cwd, '.agents/playbooks/patch-review')
  writeFileSync(join(dir, 'config.json'), '{"maxMembers":0}')
  writeFileSync(join(dir, 'roles/developer/config.json'), '{"harness":"not-installed"}')
  const playbook = await call('playbook_activate', activate)
  assert.match(playbook.instructions, /Playbook maxMembers=0/)
  assert.match(playbook.instructions, /playbook_cover/)
  await assert.rejects(
    call('playbook_delegate', { role: 'developer', name: 'api', task: 'Fix' }),
    /maxMembers=0/,
  )
  await assert.rejects(call('playbook_cover', { role: 'developer' }), /reason/)
  await assert.rejects(call('playbook_cover', { role: 'developer', reason: '  ' }), /reason/)
  assert.equal((await call('playbook_status')).covering, undefined)
  const dev = await call('playbook_cover', { role: 'developer', reason: '  maxMembers=0  ' })
  const history = await call('board_history')
  assert.equal(history.operations.find((op) => op.action === 'cover').detail.reason, 'maxMembers=0')
  assert.match(dev.instructions, /covering developer/)
  assert.match(dev.instructions, /submit-change/)
  assert.equal(
    (await call('playbook_status', { includeInstructions: true })).instructions,
    dev.instructions,
  )
  const post = await call('playbook_call', { name: 'submit-change', input: { text: 'candidate' } })
  assert.equal(post.sender, 'main')
  assert.equal(post.role, 'developer')
  const status = await call('playbook_wait', { seconds: 0 })
  assert.equal(status.maxMembers, 0)
  assert.equal(status.covering, 'developer')
  assert.ok(!('remaining' in status) && !('paused' in status))
  assert.deepEqual(status.loops, [])
  assert.match(status.notices.join(' '), /reviewer/)
  assert.deepEqual(
    status.members.map((m) => [m.id, m.role]),
    [['main', 'developer']],
  )
  assert.deepEqual(
    (await call('board_members')).members.map((m) => m.id),
    ['main'],
  )
  await call('playbook_cover', { role: 'leader' })
  const restored = await call('playbook_status', { includeInstructions: true })
  assert.equal(restored.covering, undefined)
  assert.equal(restored.instructions, playbook.instructions)
  await assert.rejects(
    call('playbook_call', { name: 'submit-change', input: { text: 'stale' } }),
    /cannot write/,
  )
  assert.equal((await call('board_read', { id: post.id })).role, 'developer')
  await call('playbook_exit')
})

test('a full Playbook forwards an unmatched subscription without changing roles', async (t) => {
  const { call, activate } = await connect(t)
  writeFileSync(join(activate.cwd, '.agents/playbooks/patch-review/config.json'), '{"maxMembers":1}')
  await call('playbook_activate', activate)
  const job = await call('playbook_delegate', { role: 'developer', name: 'api', task: 'Fix' })
  const child = await connect(t, 'api')
  await child.call('playbook_join', { invitation: job.native[0].invitation })
  await child.call('playbook_next')
  await assert.rejects(child.call('playbook_cover', { role: 'reviewer' }), /No active Playbook/)
  await child.call('playbook_call', { name: 'submit-change', input: { text: 'patch' } })
  const status = await call('playbook_wait')
  assert.equal(status.covering, undefined)
  assert.match(status.notices.join(' '), /MEMBER_QUOTA_EXCEEDED.*Playbook maxMembers=1/)
  await assert.rejects(
    call('playbook_delegate', { role: 'developer', name: 'ui', task: 'Fix UI' }),
    /MEMBER_QUOTA_EXCEEDED.*Playbook maxMembers=1.*developer@api.*playbook_cover/,
  )
  await call('playbook_cover', { role: 'developer', reason: 'Developer backend unavailable' })
  await call('playbook_cover', { role: 'leader' })
  const restored = await call('playbook_status')
  assert.equal(restored.covering, undefined)
  assert.deepEqual(
    restored.members.map((m) => m.id),
    ['main', 'developer@api'],
  )
  assert.match(status.notices.join(' '), /reviewer/)
  await call('playbook_exit')
})

test('Leader names are required and the Playbook owns each role limit', async (t) => {
  const { call, activate } = await connect(t)
  const settings = join(activate.cwd, '.teamwork/config.json')
  mkdirSync(join(activate.cwd, '.teamwork'), { recursive: true })
  writeFileSync(
    join(activate.cwd, '.agents/playbooks/patch-review/roles/developer/config.json'),
    '{"maxMembers":1}',
  )
  const override = (value) =>
    writeFileSync(settings, JSON.stringify({ roles: { 'patch-review/developer': value } }))
  override({ maxMembers: 2 })
  await assert.rejects(call('playbook_activate', activate), /maxMembers/)
  override({ model: 'fast' })
  await call('playbook_activate', activate)
  const task = { role: 'developer', task: 'Implement' }
  await assert.rejects(call('playbook_delegate', task), /name/)
  assert.deepEqual(
    (await call('playbook_status')).members.map((m) => m.id),
    ['main'],
  )
  const first = await call('playbook_delegate', { ...task, name: 'export' })
  assert.equal(first.queued, 'developer@export')
  assert.equal(first.native[0].model, 'fast')
  await assert.rejects(call('playbook_delegate', { ...task, name: 'import' }), /developer.*maxMembers=1/)
  const again = await call('playbook_delegate', { ...task, name: 'export', task: 'Continue' })
  assert.equal(again.native.length, 1)
  assert.equal(again.native[0].invitation, first.native[0].invitation)
  assert.deepEqual((await call('playbook_wait')).native, first.native)
  const pending = await call('playbook_wait', { seconds: 0 })
  assert.ok(pending.unchanged)
  assert.deepEqual(pending.native, first.native)
  assert.deepEqual(
    (await call('playbook_status')).members.slice(1).map((m) => m.name),
    ['export'],
  )
  await call('playbook_exit')
})

test(
  'Parallel native members retain their own questions, bindings, faults and progress',
  { timeout: 10000 },
  async (t) => {
    const { call, activate } = await connect(t, 'root', false, 'metadata')
    const api = await connect(t, 'api')
    const ui = await connect(t, 'ui')
    await call('playbook_activate', activate)
    const delegate = (name, task) => call('playbook_delegate', { role: 'developer', name, task })
    const a = await delegate('api', 'Build API')
    const b = await delegate('ui', 'Build UI')
    assert.equal(a.queued, 'developer@api')
    assert.equal(b.queued, 'developer@ui')
    const invitation = a.native[0].invitation
    await api.call('playbook_join', { invitation })
    await ui.call('playbook_join', { invitation: b.native.find((m) => m.role === b.queued).invitation })
    const first = await api.call('playbook_next')
    const joined = (await api.call('board_members')).members.find((m) => m.id === a.queued)
    const second = await ui.call('playbook_next')
    assert.match(first.input, /Build API/)
    assert.match(second.input, /Build UI/)
    await assert.rejects(ui.call('playbook_progress', { batch: first.batch }), /current received/)
    await ui.call('playbook_progress', { batch: second.batch })
    const { post: report } = await api.call('playbook_progress', {
      batch: first.batch,
      text: 'API checkpoint',
    })
    const { questionId } = await api.call('playbook_ask', { question: 'Which version?' })
    await call('playbook_answer', { questionId, answer: 'v3' })
    const post = await ui.call('playbook_call', { name: 'submit-change', input: { text: 'UI patch' } })
    assert.equal(post.sender, 'developer@ui')
    const review = await connect(t, 'review')
    const bindings = (await call('playbook_wait')).native
    await review.call('playbook_join', {
      invitation: bindings.find((m) => m.role === 'reviewer').invitation,
    })
    const check = await review.call('playbook_next')
    assert.match(check.input, /developer@ui/)
    const reply = await review.call('playbook_call', {
      name: 'request-changes',
      input: { text: 'new test' },
    })
    await delegate('api', 'Continue')
    await api.close()
    const snapshot = await call('playbook_status')
    const lost = snapshot.members.find((m) => m.id === a.queued)
    assert.equal(lost.fault.reason, 'disconnected')
    assert.equal(lost.fault.batchId, first.batch)
    assert.equal(lost.queued, 3)
    const other = snapshot.members.find((m) => m.id === b.queued)
    assert.equal(other.queued, 0)
    assert.ok(other.progressAt)
    assert.ok(!snapshot.native.some((m) => m.role === 'developer'))
    const restore = {
      member: a.queued,
      faultId: lost.fault.id,
      childStopped: true,
      effectsChecked: true,
    }
    await assert.rejects(ui.call('playbook_recover', restore), /No active Playbook/)
    await assert.rejects(call('playbook_recover', { ...restore, effectsChecked: false }))
    await assert.rejects(call('playbook_recover', { ...restore, faultId: 'stale' }), /current settled/)
    const recovered = await call('playbook_recover', restore)
    await assert.rejects(call('playbook_recover', restore), /faulted native/)
    const replacement = recovered.native.find((m) => m.role === a.queued)
    assert.notEqual(replacement.invitation, invitation)
    assert.equal(replacement.resumeThread, 'api')
    const { instructions } = await call(
      'playbook_join',
      { invitation: replacement.invitation },
      'new-child',
    )
    assert.ok(instructions.includes(report.id))
    assert.ok(!instructions.includes(post.id))
    assert.doesNotMatch(instructions, /API checkpoint|Build API/)
    assert.equal((await call('board_read', { id: report.id }, 'new-child')).input.text, 'API checkpoint')
    const next = await call('playbook_next', {}, 'new-child')
    const active = (await call('board_members', {}, 'new-child')).members.find((m) => m.id === a.queued)
    assert.equal(active.joinedAt, joined.joinedAt)
    assert.ok(active.lastWakeAt > joined.lastWakeAt)
    assert.match(next.input, /v3/)
    assert.match(next.input, /Continue/)
    assert.doesNotMatch(next.input, /Build API/)
    assert.equal((await call('board_read', { id: reply.id }, 'new-child')).sender, 'reviewer')
    await assert.rejects(
      call('playbook_next', { batch: first.batch, result: 'late' }, 'new-child'),
      /current batch/,
    )
    await call('playbook_exit')
    const raw = readFileSync(join(activate.cwd, '.teamwork/sessions/codex/root/events.jsonl'), 'utf8')
    assert.doesNotMatch(raw, /Build API|UI patch|Which version|tw-[a-zA-Z0-9]{6}\./)
    const [summary] = summarize(
      raw
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    )
    const member = summary.roles.find((m) => m.id === a.queued)
    assert.equal(member.role, 'developer')
    assert.equal(member.session, 'new-child')
    assert.equal(member.failed, 1)
    assert.equal(member.fault, undefined)
    assert.deepEqual(member.subscribe, ['reviews.changes_requested'])
    assert.equal(summary.batches.find((m) => m.batchId === first.batch).fault, 'disconnected')
    assert.ok(summary.batches.find((m) => m.batchId === second.batch).progressAt)
    assert.deepEqual(
      summary.batches.filter((m) => m.triggers.some((t) => t.postId === reply.id)).map((m) => m.role),
      [a.queued],
    )
  },
)

test(
  'Release retires only an idle child and preserves its subscription and member history',
  { timeout: 10000 },
  async (t) => {
    const { call, activate } = await connect(t)
    const old = await connect(t, 'old')
    const reviewer = await connect(t, 'peer')
    const candidate = { member: 'developer@api', thread: 'old' }
    const refuse = (args = candidate) => assert.rejects(call('playbook_release', args), /releasable/)
    await call('playbook_activate', activate)
    const job = await call('playbook_delegate', { role: 'developer', name: 'api', task: 'Build' })
    const ticket = job.native[0].invitation
    await old.call('playbook_join', { invitation: ticket })
    const { batch } = await old.call('playbook_next')
    const original = (await call('board_members')).members[1]
    await refuse()
    const post = await old.call('playbook_call', { name: 'submit-change', input: { text: 'A' } })
    const invitation = (await call('playbook_wait')).native.find((m) => m.role === 'reviewer').invitation
    await reviewer.call('playbook_join', { invitation })
    await reviewer.call('playbook_next')
    const { questionId } = await old.call('playbook_ask', { question: 'What else?' })
    assert.ok((await old.call('playbook_next', { batch, result: 'asked' })).idle)
    await refuse()
    const blocked = await call('playbook_wait')
    const repeated = await call('playbook_wait')
    assert.ok(repeated.unchanged)
    assert.deepEqual(repeated.questions, blocked.questions)
    assert.equal(repeated.questions[questionId].member, candidate.member)
    const answer = await call('playbook_answer', { questionId, answer: 'Tests' })
    assert.equal(answer.native.find((m) => m.role === candidate.member).state, 'idle')
    await refuse()
    const follow = await old.call('playbook_next')
    assert.match(follow.input, /Tests/)
    assert.ok((await old.call('playbook_next', { batch: follow.batch, result: 'checked' })).idle)
    assert.deepEqual((await call('playbook_status')).releasable, [candidate])
    await refuse({ ...candidate, thread: 'peer' })
    await assert.rejects(reviewer.call('playbook_release', candidate), /No active Playbook/)
    assert.deepEqual(await call('playbook_release', candidate), {
      released: candidate.member,
      thread: 'old',
    })
    await refuse()
    await assert.rejects(old.call('playbook_ask', { question: 'late' }), /No active membership/)
    await assert.rejects(
      old.call('playbook_call', { name: 'submit-change', input: { text: 'old' } }),
      /No active membership/,
    )
    const status = await call('playbook_status')
    assert.deepEqual(status.releasable, [])
    assert.deepEqual(
      status.native.map((m) => m.role),
      ['reviewer'],
    )
    assert.equal(status.members[1].lastResult, 'checked')
    const waiting = call('playbook_wait')
    await reviewer.call('playbook_call', { name: 'request-changes', input: { text: 'Fix A' } })
    const fresh = (await waiting).native.find((m) => m.role === candidate.member)
    assert.ok(fresh.invitation && fresh.invitation !== ticket)
    await assert.rejects(call('playbook_join', { invitation: ticket }, 'unused'), /claimed/)
    assert.equal(fresh.resumeThread, 'old')
    const joined = await call('playbook_join', { invitation: fresh.invitation }, 'new')
    assert.ok(joined.instructions.includes(post.id))
    await old.close()
    const next = await call('playbook_next', {}, 'new')
    assert.match(next.input, /reviews.changes_requested/)
    assert.doesNotMatch(next.input, /Build/)
    const current = (await call('board_members')).members[1]
    assert.equal(current.joinedAt, original.joinedAt)
    assert.equal(current.identity, original.identity)
    assert.equal((await call('playbook_status')).members[1].fault, undefined)
    await call('playbook_exit')
    const events = readFileSync(
      join(activate.cwd, '.teamwork/sessions/codex/first/events.jsonl'),
      'utf8',
    )
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    const releases = events.filter((e) => e.type === 'member.released')
    assert.equal(releases.length, 1)
    assert.equal(releases[0].session, 'old')
    const [released] = summarize(events.slice(0, events.indexOf(releases[0]) + 1))
    assert.equal(released.roles.find((m) => m.id === candidate.member).session, undefined)
    assert.equal(released.roster.find((m) => m.id === candidate.member).identity, original.identity)
    assert.equal(summarize(events)[0].roles.find((m) => m.id === candidate.member).session, 'new')
  },
)

test('Idle disconnects preserve the session for later work', { timeout: 10000 }, async (t) => {
  const { call, activate } = await connect(t)
  const child = await connect(t, 'idle')
  await call('playbook_activate', activate)
  const { native } = await call('playbook_delegate', {
    role: 'developer',
    name: 'developer',
    task: 'Inspect',
  })
  await child.call('playbook_join', { invitation: native[0].invitation })
  const { batch } = await child.call('playbook_next')
  assert.ok((await child.call('playbook_next', { batch, result: 'Done' })).idle)
  await call('playbook_wait')
  await child.close()
  const idle = await call('playbook_status')
  assert.equal(idle.members[1].lastResult, 'Done')
  assert.equal(idle.members[1].state, 'idle')
  assert.equal(idle.members[1].fault, undefined)
  assert.deepEqual(idle.releasable, [])
  assert.deepEqual(idle.native, [])
  assert.deepEqual((await call('playbook_wait', { seconds: 0 })).notices, [])
  const follow = await call('playbook_delegate', {
    role: 'developer',
    name: 'developer',
    task: 'Continue',
  })
  const { invitation, resumeThread } = follow.native[0]
  assert.equal(resumeThread, 'idle')
  const restored = await call('playbook_join', { invitation }, resumeThread)
  assert.doesNotMatch(restored.instructions, /Fresh session/)
  const next = await call('playbook_next', {}, resumeThread)
  assert.equal(next.input, 'Leader assignment: Continue')
  await call('playbook_exit')
})

test('A disconnect after redispatch still faults a parked child before pickup', async (t) => {
  const { call, activate } = await connect(t)
  const child = await connect(t, 'parked')
  await call('playbook_activate', activate)
  const delegate = (task) => call('playbook_delegate', { role: 'developer', name: 'api', task })
  const { native } = await delegate('Inspect')
  await child.call('playbook_join', { invitation: native[0].invitation })
  const { batch } = await child.call('playbook_next')
  assert.ok((await child.call('playbook_next', { batch, result: 'Done' })).idle)
  await delegate('Continue')
  await child.close()
  const { members } = await call('playbook_status')
  assert.equal(members[1].fault.reason, 'disconnected')
  assert.ok(members[1].fault.batchId && members[1].fault.batchId !== batch)
  await call('playbook_exit')
})

test(
  'A lost native member fails its assignment and cannot be silently replaced',
  { timeout: 10000 },
  async (t) => {
    const { call, activate } = await connect(t, 'root')
    const child = await connect(t, 'worker')
    await call('playbook_activate', activate)
    const { native } = await call('playbook_delegate', {
      role: 'developer',
      name: 'developer',
      task: 'Fix',
    })
    const invitation = native[0].invitation
    await child.call('playbook_join', { invitation })
    await child.call('playbook_next')
    await child.close()
    assert.match((await call('playbook_wait')).members[1].failure, /disconnected/)
    await assert.rejects(call('playbook_join', { invitation }, 'replacement'), /already claimed/)
    await call('playbook_exit')
  },
)

test(
  'Members without subscriptions join on first assignment and reuse the same idle session',
  { timeout: 10000 },
  async (t) => {
    const { call, activate } = await connect(t, 'ordinary')
    const path = join(activate.cwd, '.agents/playbooks/patch-review/roles/developer/ROLE.md')
    writeFileSync(path, readFileSync(path, 'utf8').replace('subscribe: [reviews.changes_requested]', ''))
    const { native } = await call('playbook_activate', activate)
    assert.deepEqual(native, [])
    const { native: assigned } = await call('playbook_delegate', {
      role: 'developer',
      name: 'developer',
      task: 'Investigate',
    })
    assert.deepEqual(
      assigned.map((m) => m.role),
      ['developer'],
    )
    const child = await connect(t, 'dev')
    await child.call('playbook_join', {
      invitation: assigned.find((m) => m.role === 'developer').invitation,
    })
    const batch = await child.call('playbook_next')
    assert.ok((await child.call('playbook_next', { batch: batch.batch, result: 'ready' })).idle)
    const follow = await call('playbook_delegate', {
      role: 'developer',
      name: 'developer',
      task: 'Implement',
    })
    assert.deepEqual(
      follow.native.find((m) => m.role === 'developer'),
      { role: 'developer', thread: 'dev', state: 'idle' },
    )
    assert.match((await child.call('playbook_next')).input, /Implement/)
    await call('playbook_exit')
  },
)

test(
  'A local edit and MR start only the assigned roles and advisory review can report during the next task',
  { timeout: 15000 },
  async (t) => {
    const { call, activate } = await connect(t)
    const dir = join(activate.cwd, '.agents/playbooks/patch-review')
    const definition = join(dir, 'PLAYBOOK.md')
    writeFileSync(
      definition,
      readFileSync(definition, 'utf8')
        .replace('[developer, reviewer]', '[architect, developer, reviewer, verifier, shipper]')
        .replace('spec: "0.3"', 'spec: "0.3"\nsubscribe: [operations.mr_created, reviews.reported]'),
    )
    for (const role of ['architect', 'verifier', 'shipper']) {
      const member = join(dir, 'roles', role)
      mkdirSync(member)
      const subscription = role === 'verifier' ? 'subscribe: [changes.ready]' : ''
      writeFileSync(
        join(member, 'ROLE.md'),
        `---\ndescription: Act as ${role}.\n${subscription}\n---\nComplete the assignment.`,
      )
    }
    writer(join(dir, 'roles/shipper'), 'open-mr', 'operations.mr_created')
    writer(join(dir, 'roles/reviewer'), 'report', 'reviews.reported')
    writeFileSync(join(dir, 'roles/shipper/config.json'), '{"model":"fast"}')
    assert.deepEqual((await call('playbook_activate', activate)).native, [])
    const developer = await connect(t, 'developer')
    const shipper = await connect(t, 'shipper')
    for (const [member, task, child] of [
      ['developer', 'Fix a typo', developer],
      ['shipper', 'Open an MR', shipper],
    ]) {
      const { native } = await call('playbook_delegate', { role: member, name: member, task })
      assert.deepEqual(
        native.map((m) => m.role),
        [member],
      )
      assert.equal(native[0].model, member === 'shipper' ? 'fast' : undefined)
      await child.call('playbook_join', { invitation: native[0].invitation })
      const work = await child.call('playbook_next')
      if (member === 'shipper') {
        await child.call('playbook_call', { name: 'open-mr', input: { text: 'MR 1' } })
        assert.match((await call('playbook_wait')).notices.join(' '), /operations.mr_created/)
      }
      assert.ok((await child.call('playbook_next', { batch: work.batch, result: 'done' })).idle)
      const status = await call('playbook_wait')
      assert.deepEqual(status.native, [])
      assert.equal(status.members.length, member === 'developer' ? 2 : 3)
    }
    const review = await connect(t, 'reviewer')
    const start = await call('playbook_delegate', {
      role: 'reviewer',
      name: 'reviewer',
      task: 'Background review of MR 1 at revision A',
    })
    assert.deepEqual(
      start.native.map((m) => m.role),
      ['reviewer'],
    )
    await review.call('playbook_join', { invitation: start.native[0].invitation })
    const batch = await review.call('playbook_next')
    const next = await call('playbook_delegate', {
      role: 'developer',
      name: 'developer',
      task: 'Investigate task B',
    })
    assert.deepEqual(
      next.native.filter((m) => m.state === 'idle').map((m) => m.role),
      ['developer'],
    )
    const other = await developer.call('playbook_next')
    assert.match(other.input, /task B/)
    assert.deepEqual((await call('playbook_wait', { seconds: 0 })).notices, [])
    const posted = await review.call('playbook_call', {
      name: 'report',
      input: { text: 'MR 1, revision A: incorrect label' },
    })
    const done = review.call('playbook_next', { batch: batch.batch, result: 'reported' })
    const update = await call('playbook_wait', { seconds: 0 })
    assert.match(update.notices.join(' '), /reviews.reported/)
    const report = await call('board_read', { id: posted.id })
    assert.match(report.input.text, /MR 1, revision A/)
    assert.deepEqual((await call('playbook_wait', { seconds: 0 })).notices, [])
    const current = update.members.find((m) => m.id === 'developer')
    assert.equal(current.running, true)
    assert.equal(current.queued, 0)
    const finished = await Promise.all([
      done,
      developer.call('playbook_next', { batch: other.batch, result: 'B' }),
    ])
    assert.ok(finished.every((m) => m.idle))
    await call('playbook_exit')
  },
)

test(
  'mixed native and ACP harnesses, model override and rejected harness leave the thread usable',
  { timeout: 30000 },
  async (t) => {
    const { call, activate } = await connect(t)
    const playbook = join(activate.cwd, '.agents/playbooks/patch-review')
    const config = join(playbook, 'roles/developer/config.json')
    writeFileSync(config, JSON.stringify({ harness: 'external', model: 'standard' }))
    await assert.rejects(
      call('playbook_activate', activate),
      /requires an ACP command for harness external/,
    )
    mkdirSync(join(activate.cwd, '.teamwork'), { recursive: true })
    const hostConfig = join(activate.cwd, '.teamwork/config.json')
    writeFileSync(hostConfig, '{"profiles":{}}')
    await assert.rejects(call('playbook_activate', activate), /Invalid Teamwork configuration/)
    writeFileSync(
      hostConfig,
      JSON.stringify({
        harnesses: {
          codex: ['unused-on-codex'],
          external: [
            process.execPath,
            fileURLToPath(new URL('member.mjs', import.meta.url)),
            '--expect-quick',
          ],
        },
        roles: {
          'patch-review/developer': { model: 'quick' },
          'patch-review/reviewer': { harness: 'codex' },
        },
      }),
    )
    await call('playbook_activate', activate)
    await call('board_add_goal', { text: 'Export API' })
    const job = await call('playbook_delegate', { role: 'developer', name: 'api', task: 'Add export' })
    assert.deepEqual(job.native, [])
    assert.equal(job.queued, 'developer@api')
    const blocked = await call('playbook_wait')
    const questionId = Object.keys(blocked.questions)[0]
    assert.equal(blocked.questions[questionId]?.member, job.queued, JSON.stringify(blocked))
    await call('playbook_answer', { questionId, answer: 'CSV' })
    const pending = await call('playbook_wait')
    assert.deepEqual(
      pending.native.map((m) => m.role),
      ['reviewer'],
    )
    const reviewer = await connect(t, 'reviewer')
    await reviewer.call('playbook_join', { invitation: pending.native[0].invitation })
    const posts = await reviewer.call('board_search', { query: 'patch 1' })
    assert.equal(posts.messages[0].sender, job.queued)
    await call('playbook_exit')
  },
)

test(
  'After a failed ACP turn only a new batch reconnects to the original session',
  { timeout: 20000 },
  async (t) => {
    const { call, activate } = await connect(t, 'leader', true)
    await call('playbook_activate', activate)
    const delegate = (task) => call('playbook_delegate', { role: 'developer', name: 'api', task })
    await delegate('fail this turn')
    const failed = await call('playbook_wait')
    assert.match(failed.notices.join(' '), /developer@api failed.*Check side effects/)
    assert.deepEqual(failed.questions, {})
    const before = (await call('board_members')).members
    await delegate('new assignment')
    const next = await call('playbook_wait')
    assert.deepEqual(
      Object.values(next.questions).map((q) => q.member),
      ['developer@api'],
    )
    const after = (await call('board_members')).members
    assert.equal(after.length, 2)
    assert.equal(after[1].joinedAt, before[1].joinedAt)
    assert.ok(after[1].lastWakeAt > before[1].lastWakeAt)
    await call('playbook_exit')
  },
)

test('an unavailable ACP model fails the assignment before a prompt', { timeout: 20000 }, async (t) => {
  const { call, activate } = await connect(t, 'leader', true)
  writeFileSync(
    join(activate.cwd, '.agents/playbooks/patch-review/roles/developer/config.json'),
    '{"model":"unavailable"}',
  )
  await call('playbook_activate', activate)
  await call('playbook_delegate', {
    role: 'developer',
    name: 'developer',
    task: 'Do not run with another model',
  })
  const result = await call('playbook_wait')
  assert.match(result.members[1].failure, /could not select ACP model unavailable/)
  assert.deepEqual(result.questions, {})
  await call('playbook_exit')
})

function hooks(home, session_id) {
  const plugin = resolve('dist/codex/plugins/teamwork')
  const manifest = JSON.parse(readFileSync(join(plugin, '.codex-plugin/plugin.json'), 'utf8'))
  const { hooks } = JSON.parse(readFileSync(join(plugin, manifest.hooks), 'utf8'))
  const post = hooks.PostToolUse[0]
  const match = new RegExp(post.matcher)
  for (const tool of [
    'Bash',
    'apply_patch',
    'spawn_agent',
    'list_agents',
    'mcp__teamwork_leader__playbook_call',
  ])
    assert.ok(!match.test(tool))
  return (event = {}) => {
    const hook_event_name = event.tool_name ? 'PostToolUse' : 'UserPromptSubmit'
    if (event.tool_name) assert.match(event.tool_name, match)
    const input = JSON.stringify({
      session_id,
      hook_event_name,
      prompt: 'PRIVATE',
      tool_response: 'PRIVATE',
      ...event,
    })
    const out = execSync(hooks[hook_event_name][0].hooks[0].command, {
      input,
      env: { HOME: home, PLUGIN_ROOT: plugin, PATH: process.env.PATH },
      encoding: 'utf8',
      timeout: 3000,
    })
    assert.deepEqual(JSON.parse(out), {})
  }
}

test('human text stays in the active local journal, including idle follow-ups', async (t) => {
  const { call, activate } = await connect(t, 'conversation')
  const hook = hooks(activate.cwd, 'conversation')
  const text = '下一步？\n' + '检查📦'.repeat(12000) + ' 结束'
  hook({ prompt: 'BEFORE' })
  await call('playbook_activate', activate)
  hook({ agent_id: 'worker', prompt: 'OTHER' })
  hook({ prompt: 'go on', transcript_path: '/PRIVATE/path', tool_input: { message: 'PRIVATE' } })
  hook({ prompt: text })
  hook({ prompt: 'Bearer abc123 tw-abcABC.' + 'b'.repeat(36) })
  hook({ prompt: 'api_key=PRIVATE password="PRIVATE value"' })
  assert.deepEqual((await call('board_list')).messages, [])
  await call('playbook_exit')
  hook({ prompt: 'AFTER' })
  const raw = readFileSync(
    join(activate.cwd, '.teamwork/sessions/codex/conversation/events.jsonl'),
    'utf8',
  )
  assert.doesNotMatch(raw, /PRIVATE|BEFORE|AFTER|OTHER|abc123|tw-abcABC/)
  const events = raw
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  const inputs = events.filter((e) => e.type === 'user.input')
  assert.deepEqual(
    inputs.map((e) => e.input),
    ['go on', text, 'Bearer [redacted] [invitation]', 'api_key=[redacted] password=[redacted]'],
  )
  const [run] = summarize(events)
  assert.equal(run.coordination.inputs, 4)
  assert.equal(run.dispatches, 0)
  assert.equal(run.posts, 0)
})

test('bundled hooks retain only active Leader coordination with bound members', async (t) => {
  const { call, activate } = await connect(t, 'root', false, 'metadata')
  const hook = hooks(activate.cwd, 'root')
  const dir = join(activate.cwd, '.teamwork/sessions/codex')
  hook()
  assert.ok(!existsSync(dir))
  await call('playbook_activate', activate)
  hook() // idle
  const {
    native: [binding],
  } = await call('playbook_delegate', { role: 'developer', name: 'developer', task: 'Fix export' })
  const target = binding.taskName
  const message = { tool_name: 'send_message', tool_input: { target, message: 'PRIVATE' } }
  hook(message) // not joined yet
  await call('playbook_join', { invitation: binding.invitation }, 'child')
  await call('playbook_next', {}, 'child')
  hook({ session_id: 'other' })
  hook({ agent_id: 'child' })
  hook({ ...message, tool_input: { target: 'unrelated' } })
  hook()
  hook(message)
  hook({ tool_name: 'collaborationfollowup_task', tool_input: { target: '/root/' + target } })
  hook({ tool_name: 'multi_agent_v1.send_input', tool_input: { id: 'child', interrupt: true } })
  hook({ tool_name: 'interrupt_agent', tool_input: { target: 'child' } })
  await call('playbook_exit')
  hook(message)
  assert.ok(!existsSync(join(dir, 'other')))
  const raw = readFileSync(join(dir, 'root/events.jsonl'), 'utf8')
  for (const value of [target, 'unrelated', 'PRIVATE', binding.invitation])
    assert.ok(!raw.includes(value))
  const events = raw
    .trim()
    .split('\n')
    .map((s) => JSON.parse(s))
  const [run] = summarize(events)
  assert.deepEqual(run.coordination, { inputs: 2, messages: 1, followups: 1, interrupts: 2 })
  assert.equal(run.dispatches, 1)
  const actions = events.filter((e) => e.type === 'leader.action')
  assert.ok(actions.every((e) => e.role === 'developer' && e.batchId === run.batches[0].batchId))
  assert.deepEqual(Object.keys(actions[0]).sort(), [
    'action',
    'activationId',
    'batchId',
    'id',
    'role',
    'time',
    'type',
  ])
  assert.deepEqual(Object.keys(events.find((e) => e.type === 'user.input')).sort(), [
    'activationId',
    'id',
    'time',
    'type',
  ])
})

test('the Board survives a Codex process restart with observation off', async (t) => {
  const { call, activate, close } = await connect(t, 'root', false, 'off')
  const first = await call('playbook_activate', activate)
  const { post } = await call('playbook_progress', { text: 'Checked headers' })
  await call('playbook_delegate', { role: 'developer', name: 'api', task: 'Fix export' })
  hooks(activate.cwd, 'root')()
  const other = await connect(t, 'root', false, 'off', activate.cwd)
  await assert.rejects(
    other.call('playbook_activate', { ...activate, goal: 'Rejected' }),
    /already active/,
  )
  await assert.rejects(other.call('board_list'), /No active Playbook/)
  await close()
  const reopened = await other.call('playbook_activate', { ...activate, goal: 'Check dates' })
  assert.notEqual(reopened.activation, first.activation)
  assert.deepEqual(reopened.native, [])
  assert.deepEqual(
    (await other.call('board_goals')).goals.map((g) => g.text),
    [activate.goal, 'Check dates'],
  )
  assert.deepEqual(
    (await other.call('board_list')).messages.map((m) => m.id),
    [post.id],
  )
  assert.deepEqual(await other.call('board_read', { id: post.id }), post)
  const { operations } = await other.call('board_history')
  assert.equal(operations.find((op) => op.action === 'publish').activationId, first.activation)
  assert.equal(operations.at(-1).activationId, reopened.activation)
  await other.call('playbook_exit')
  assert.ok(!existsSync(join(activate.cwd, '.teamwork/sessions/codex/root/events.jsonl')))
})

test('a resumed Main offers the old child a fresh invitation only on demand', async (t) => {
  const root = await connect(t, 'root', false, 'off')
  const { activate } = root
  const task = { role: 'developer', name: 'api', task: 'First task' }
  await root.call('playbook_activate', activate)
  const [first] = (await root.call('playbook_delegate', task)).native
  await root.call('playbook_join', { invitation: first.invitation }, 'child')
  const previous = await root.call('playbook_next', {}, 'child')
  await root.close()
  const { call } = await connect(t, 'root', false, 'off', activate.cwd)
  assert.deepEqual((await call('playbook_list', { cwd: activate.cwd })).boards, ['patch-review'])
  assert.deepEqual((await call('playbook_list', { cwd: activate.cwd }, 'other')).boards, [])
  assert.deepEqual((await call('playbook_activate', activate)).native, [])
  const [next] = (await call('playbook_delegate', { ...task, task: 'Check effects' })).native
  assert.equal(next.resumeThread, 'child')
  assert.equal(next.model, undefined)
  const ui = (await call('playbook_delegate', { ...task, name: 'ui' })).native.find(
    (m) => m.role === 'developer@ui',
  )
  assert.equal(ui.resumeThread, undefined)
  await assert.rejects(
    call('playbook_join', { invitation: ui.invitation }, 'child'),
    /Invalid or already claimed/,
  )
  assert.notEqual(next.invitation, first.invitation)
  const joined = await call('playbook_join', { invitation: next.invitation }, 'child')
  assert.doesNotMatch(joined.instructions, /Fresh session/)
  const batch = await call('playbook_next', {}, 'child')
  assert.notEqual(batch.batch, previous.batch)
  assert.match(batch.input, /Check effects/)
  assert.doesNotMatch(batch.input, /First task/)
  await call('playbook_exit')
  await call('playbook_activate', activate)
  const [fallback] = (await call('playbook_delegate', task)).native
  assert.equal(fallback.resumeThread, 'child')
  const fresh = await call('playbook_join', { invitation: fallback.invitation }, 'new-child')
  assert.match(fresh.instructions, /Fresh session/)
  await call('playbook_exit')
  await call('playbook_activate', activate)
  assert.equal((await call('playbook_delegate', task)).native[0].resumeThread, 'new-child')
  await call('playbook_exit')
})

for (const unavailable of [false, true])
  test(
    'ACP restores a member across processes, missing session: ' + unavailable,
    { timeout: 20000 },
    async (t) => {
      const first = await connect(t, 'root', true, 'off')
      const { activate } = first
      const job = { role: 'developer', name: 'api', task: 'Inspect' }
      await first.call('playbook_activate', activate)
      await first.call('playbook_delegate', job)
      const status = await first.call('playbook_wait')
      assert.equal(Object.values(status.questions)[0]?.member, 'developer@api')
      await first.close()
      const { call } = await connect(t, 'root', false, 'off', activate.cwd)
      if (unavailable) {
        const file = join(activate.cwd, '.teamwork/config.json')
        const config = JSON.parse(readFileSync(file, 'utf8'))
        config.harnesses.script.push('--missing')
        writeFileSync(file, JSON.stringify(config))
      }
      await call('playbook_activate', activate)
      await call('playbook_delegate', { ...job, task: 'Verify resume' })
      const result = await call('playbook_wait')
      const settled = result.busy ? await call('playbook_wait') : result
      assert.ok(
        Object.values(settled.questions).some(
          (q) => q.question === (unavailable ? 'fresh' : 'restored'),
        ),
        JSON.stringify(settled),
      )
      await call('playbook_exit')
    },
  )

test('a released thread can rejoin only its own member with a new invitation', async (t) => {
  const { call, activate } = await connect(t)
  const first = await connect(t, 'worker')
  await call('playbook_activate', activate)
  const delegate = (name) => call('playbook_delegate', { role: 'developer', name, task: name })
  const [old] = (await delegate('api')).native
  await first.call('playbook_join', { invitation: old.invitation })
  const { batch } = await first.call('playbook_next')
  await first.call('playbook_next', { batch, result: 'done' })
  await call('playbook_release', { member: 'developer@api', thread: 'worker' })
  await first.close()
  const [ui] = (await delegate('ui')).native
  const join = (invitation) => call('playbook_join', { invitation }, 'worker')
  await assert.rejects(join(ui.invitation), /already claimed/)
  await assert.rejects(join(old.invitation), /already claimed/)
  const api = (await delegate('api')).native.find((m) => m.role === 'developer@api')
  assert.equal(api.resumeThread, 'worker')
  assert.doesNotMatch((await join(api.invitation)).instructions, /Fresh session/)
  assert.notEqual((await call('playbook_next', {}, 'worker')).batch, batch)
  await call('playbook_exit')
})

test('Codex 0.4 binds sender, delivers an unkeyed message and restores context without replay', async (t) => {
  const { call, activate } = await connect(t)
  const { call: dev } = await connect(t, 'child-1')
  cpSync('examples/messages/patch-review', join(activate.cwd, '.agents/playbooks/patch-review'), {
    recursive: true,
  })
  const active = await call('playbook_activate', activate)
  assert.match(active.instructions, /send_message/)
  const { goal } = await call('write_goal', { action: 'add', text: 'confirm export' })
  assert.equal((await call('read_goals')).goals.length, 2)
  await call('write_goal', { action: 'complete', ...goal })
  await assert.rejects(call('board_members'), /0.4/)
  await assert.rejects(call('send_message', { sender: 'fake', content: 'test' }))
  const { message, native } = await call('send_message', {
    content: 'Implement',
    receivers: ['developer@api'],
    task: 'export',
  })
  await dev('playbook_join', { invitation: native[0].invitation })
  const work = await dev('playbook_next')
  assert.ok(work.input.includes(message.id))
  assert.equal((await dev('read_messages', { ids: [message.id] })).messages[0].content, 'Implement')
  await assert.rejects(dev('write_goal', { action: 'add', text: 'no' }), /Leader/)
  const { message: reply } = await dev('send_message', { content: 'ready?', replyTo: message.id })
  assert.equal(reply.sender, 'developer@api')
  assert.equal(
    (await call('read_messages', { query: 'ready?', receiver: 'main' })).messages[0].id,
    reply.id,
  )
  await dev('playbook_next', { batch: work.batch, result: 'blocked' })
  await call('playbook_exit')
  await call('playbook_activate', activate)
  assert.equal((await call('read_members')).members.length, 2)
  assert.equal((await call('read_messages', { task: 'export' })).messages.length, 2)
  assert.equal((await call('playbook_status')).native.length, 0)
  await call('playbook_exit')
})

test('Codex 0.4 connects a message-only ACP seat', { timeout: 20000 }, async (t) => {
  const { call, activate } = await connect(t, 'leader', true)
  cpSync('examples/messages/patch-review', join(activate.cwd, '.agents/playbooks/patch-review'), {
    recursive: true,
  })
  const config = join(activate.cwd, '.teamwork/config.json')
  const host = JSON.parse(readFileSync(config, 'utf8'))
  host.harnesses.script[1] = fileURLToPath(new URL('../../dsh/test/acp-fixture.mjs', import.meta.url))
  writeFileSync(config, JSON.stringify(host))
  await call('playbook_activate', activate)
  await call('send_message', { receivers: ['developer'], content: 'inspect' })
  const result = await call('playbook_wait')
  const { messages } = await call('read_messages', { receiver: 'main' })
  assert.equal(messages[0]?.preview, 'checked', JSON.stringify(result))
  await call('playbook_exit')
})
