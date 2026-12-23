import test from 'node:test'
import { execSync } from 'node:child_process'
import { listenMcp } from '@compforge/teamwork-acp'
import { nativeMembers } from '../dist/native.js'
import { connect as socketConnect } from 'node:net'
import { setImmediate as tick } from 'node:timers/promises'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { RunnerRegistry, PlaybookRun, loadPlaybook, summarize } from '@compforge/teamwork'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

async function drain(call) {
  for (let i = 0; i < 12; i++) {
    const status = await call('playbook_wait', { seconds: 3 })
    if (!status.busy) return call('read_members')
  }
  throw new Error('Member turns did not settle')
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
    listTools: () => client.listTools(),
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
  const status = await call('read_members')
  assert.equal(status.instructions, undefined)
  const recovered = await call('read_members', { includeInstructions: true })
  assert.deepEqual(recovered, { ...status, instructions: opened.instructions })
  assert.match(recovered.instructions, /Ask before publishing/)
  assert.ok(recovered.instructions.endsWith(policy))
})

test(
  'Codex isolates simultaneous threads and rejects unbound tool calls',
  { timeout: 15000 },
  async (t) => {
    const { call, activate } = await connect(t)
    const { entries } = await call('playbook_list', { cwd: activate.cwd })
    assert.equal(entries[0].name, activate.name)
    await assert.rejects(call('read_messages'), /No active Playbook/)
    await assert.rejects(call('playbook_activate', activate, ''), /threadId/)
    const first = await call('playbook_activate', activate)
    assert.equal(first.playbook, activate.name)
    assert.equal((await call('read_members')).playbook, activate.name)
    assert.match(first.instructions, /playbook_wait/)
    await assert.rejects(call('read_members', {}, 'other'), /No active Playbook/)
    const second = await call('playbook_activate', activate, 'other')
    assert.notEqual(first.activation, second.activation)
    const child = await connect(t, 'developer')
    assert.deepEqual(first.native, [])
    assert.deepEqual(
      (await call('read_members')).members.map((m) => m.id),
      ['main'],
    )
    const [initial] = (await call('read_goals')).goals
    assert.equal(initial.text, activate.goal)
    const { goal: dates } = await call('write_goal', { action: 'add', text: 'Check dates' })
    assert.equal(dates.text, 'Check dates')
    assert.equal(new Date(dates.createdAt).toISOString(), dates.createdAt)
    assert.deepEqual(
      (await call('read_goals', {}, 'other')).goals.map((g) => g.text),
      [activate.goal],
    )
    assert.deepEqual((await call('playbook_wait', { seconds: 0 })).notices, [])
    const assignment = await call('post_message', { receivers: ['developer'], content: 'Fix export' })
    await child.call('playbook_join', { invitation: assignment.native[0].invitation })
    const publicView = await child.call('read_members')
    const reviewer = publicView.roles.find((r) => r.id === 'reviewer')
    assert.deepEqual(reviewer, {
      id: 'reviewer',
      description: 'Check the proposed change against its goal.',
      watch: ['changes.ready'],
      assigned: 0,
    })
    const joined = publicView.members
    assert.equal(publicView.native, undefined)
    assert.equal(publicView.releasable, undefined)
    assert.equal(publicView.instructions, undefined)
    assert.equal(publicView.loops, undefined)
    assert.equal(publicView.roles.find((r) => r.id === 'developer').assigned, 1)
    assert.deepEqual(
      joined.map((m) => m.id),
      ['main', 'developer'],
    )
    assert.ok(joined[0].joinedAt)
    assert.equal(joined[0].role, 'leader')
    assert.equal(joined[1].lastWakeAt, undefined)
    assert.deepEqual(await child.call('read_goals'), { goals: [initial, dates] })
    await assert.rejects(child.call('write_goal', { action: 'add', text: 'forged' }), /Leader/)
    await assert.rejects(child.call('write_goal', { action: 'complete', ...initial }), /Leader/)
    assert.deepEqual((await call('write_goal', { action: 'complete', ...initial })).goal, initial)
    assert.deepEqual(await child.call('read_goals'), { goals: [dates] })
    await child.call('playbook_next')
    assert.ok((await call('read_members')).members[1].lastWakeAt)
    await child.call('post_message', { topic: reviewer.watch[0], content: 'only in the first thread' })
    // This subscription fired before the Leader started waiting.
    const pending = await call('playbook_wait')
    assert.deepEqual(
      pending.native.filter((m) => m.invitation).map((m) => m.role),
      ['reviewer'],
    )
    assert.equal((await call('read_messages', { topic: 'changes.ready' })).messages.length, 1)
    assert.deepEqual((await call('read_messages', { topic: 'changes.ready' }, 'other')).messages, [])
    assert.equal((await call('read_members')).members[2].phase, 'running')
    assert.deepEqual(
      (await call('read_members', {}, 'other')).members.map((m) => m.id),
      ['main'],
    )
    await assert.rejects(call('post_message', { sender: 'developer', content: 'forged' }))
    await assert.rejects(call('playbook_activate', activate), /Exit the active/)
    await call('playbook_exit')
    await assert.rejects(call('read_messages'), /No active Playbook/)
    assert.equal((await call('read_members', {}, 'other')).activation, second.activation)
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
    await call('post_message', { receivers: ['developer'], content: 'Add export' })
    const blocked = await call('playbook_wait')
    const [q] = (await call('read_messages', { receiver: 'main' })).messages
    assert.equal(q.preview, 'Which format?', JSON.stringify(blocked))
    const questionId = q.id
    await call('post_message', { replyTo: questionId, content: 'CSV' })
    const idle = await drain(call)
    assert.deepEqual(
      idle.members.slice(1).map((m) => m.lastResult),
      ['developer 2', 'reviewer 2'],
    )
    const reviews = await call('read_messages', { query: 'reviews.' })
    assert.deepEqual(reviews.messages.map((m) => m.topic).sort(), [
      'reviews.approved',
      'reviews.changes_requested',
    ])
    await call('playbook_exit')
    await call('playbook_activate', activate)
    assert.deepEqual((await call('read_messages', { query: 'reviews.' })).messages, reviews.messages)
    await assert.rejects(call('post_message', { replyTo: 'missing', content: 'stale' }), /Unknown/)
    await call('playbook_exit')
  },
)

test(
  'A timed wait leaves the assignment running and exit releases a pending wait',
  { timeout: 20000 },
  async (t) => {
    const { call, activate } = await connect(t, 'first', true)
    const first = await call('playbook_activate', activate)
    await call('post_message', { receivers: ['developer'], content: 'wait for interruption' })
    const pending = await call('playbook_wait', { seconds: 1 })
    assert.deepEqual(pending, { busy: true, notices: [], native: [], loops: [] })
    assert.deepEqual(await call('playbook_wait', { seconds: 1 }), pending)
    assert.equal((await call('read_members')).members[1].phase, 'running')
    const interrupted = assert.rejects(call('playbook_wait'), /Playbook exited/)
    const exiting = await call('playbook_exit')
    assert.equal(exiting.closed, first.activation)
    await interrupted
    await assert.rejects(call('read_members'), /No active Playbook/)
  },
)

test(
  'Cancelling a pending wait leaves a later notice for the next live wait',
  { timeout: 10000 },
  async (t) => {
    const { call, activate } = await connect(t)
    const { call: child } = await connect(t, 'child')
    await call('playbook_activate', activate)
    const { native } = await call('post_message', { receivers: ['developer@api'], content: 'Build' })
    await child('playbook_join', { invitation: native[0].invitation })
    await child('playbook_next')
    const controller = new AbortController()
    const waiting = assert.rejects(call('playbook_wait', {}, undefined, controller.signal), /abort/i)
    await assert.rejects(call('playbook_wait', { seconds: 0 }), /already pending/)
    controller.abort()
    await waiting
    await call('read_members')
    const {
      message: { id: questionId },
    } = await child('post_message', { receivers: ['main'], content: 'Which target?' })
    const notice = await call('playbook_wait')
    assert.ok(notice.notices.some((n) => n.includes(questionId)))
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
    await call('playbook_activate', activate)
    const { native } = await call('post_message', { receivers: ['developer'], content: 'Fix export' })
    assert.deepEqual(
      native.map((m) => m.role),
      ['developer'],
    )
    const developer = { invitation: native[0].invitation }
    await assert.rejects(call('playbook_join', developer), /already bound/)
    const joined = await dev('playbook_join', developer)
    assert.match(joined.instructions, /You are developer.*Export data/)
    await assert.rejects(call('playbook_join', developer, 'intruder'), /already claimed/)
    await assert.rejects(dev('post_message', { receivers: ['reviewer'], content: 'wrong' }), /Unknown/)
    await call('post_message', { topic: 'changes.scope', content: 'CSV only' })
    assert.equal((await dev('read_messages', { query: 'CSV' })).messages[0].sender, 'main')
    const work = await dev('playbook_next')
    assert.match(work.input, /read_messages/)
    const {
      message: { id: questionId },
    } = await dev('post_message', { receivers: ['main'], kind: 'question', content: 'Which delimiter?' })
    assert.ok((await call('playbook_wait')).notices.some((n) => n.includes(questionId)))
    await assert.rejects(call('post_message', { kind: 'answer', content: 'invalid' }), /replyTo/)
    await call('post_message', { kind: 'answer', replyTo: questionId, content: 'comma' })
    const answer = await dev('playbook_next', { batch: work.batch, result: 'asked' })
    assert.ok(
      answer.input.includes(
        (await call('read_messages', { receiver: 'developer', kind: 'answer' })).messages.at(-1).id,
      ),
    )
    await assert.rejects(
      dev('playbook_next', { batch: work.batch, result: 'duplicate' }),
      /current batch/,
    )
    const waiting = call('playbook_wait')
    await dev('post_message', { topic: 'changes.ready', content: 'patch A' })
    const request = await waiting
    assert.deepEqual(
      request.native.map((m) => m.role),
      ['reviewer'],
    )
    assert.equal(request.members, undefined)
    const reviewer = { invitation: request.native.find((m) => m.role === 'reviewer').invitation }
    assert.equal((await review('playbook_join', reviewer)).role, 'reviewer')
    const first = await review('playbook_next')
    assert.match(first.input, /changes.ready/)
    assert.deepEqual(await dev('playbook_next', { batch: answer.batch, result: 'A' }), { idle: true })
    const revision = call('playbook_wait')
    await review('post_message', { topic: 'reviews.changes_requested', content: 'test A' })
    const wake = await revision
    const resume = { role: 'developer', thread: 'child-1', state: 'idle' }
    assert.deepEqual(
      wake.native.find((m) => m.role === 'developer'),
      resume,
    )
    const repeated = await call('playbook_wait', { seconds: 0 })
    assert.deepEqual(repeated.native, [resume])
    const fix = await dev('playbook_next')
    assert.match(fix.input, /reviews.changes_requested/)
    assert.ok((await review('playbook_next', { batch: first.batch, result: 'changes requested' })).idle)
    await dev('post_message', { topic: 'changes.ready', content: 'patch B' })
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
    await review('post_message', { topic: 'reviews.approved', content: 'B' })
    assert.match((await call('playbook_wait')).notices.join(' '), /reviews.approved/)
    const settled = await Promise.all([
      dev('playbook_next', { batch: fix.batch, result: 'B' }),
      review('playbook_next', { batch: second.batch, result: 'approved B' }),
    ])
    assert.ok(settled.every((s) => s.idle))
    assert.deepEqual(
      (await call('read_members')).members.slice(1).map((m) => m.lastResult),
      ['B', 'approved B'],
    )
    const changes = await call('read_messages', { topic: 'changes.ready' })
    const roster = async () =>
      (await call('read_members')).members.map(({ identity, joinedAt, lastWakeAt }) => ({
        identity,
        joinedAt,
        lastWakeAt,
      }))
    const joinedMembers = await roster()
    await call('playbook_exit')
    await assert.rejects(review('read_messages', { topic: 'changes.ready' }))
    const reopened = await call('playbook_activate', activate)
    assert.deepEqual(reopened.native, [])
    assert.deepEqual(
      (await call('read_messages', { topic: 'changes.ready' })).messages,
      changes.messages,
    )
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
    assert.equal(original.posts, 8)
    assert.equal(fresh.posts, 0)
    assert.deepEqual(original.bySource, { direct: 2, subscription: 3 })
    assert.equal(original.roles.find((r) => r.id === 'developer').session, 'child-1')
    assert.deepEqual(
      original.batches.map((b) => b.batchId),
      [work.batch, answer.batch, first.batch, fix.batch, second.batch],
    )
    assert.ok(original.batches.every((b) => b.received && b.outcome === 'completed'))
    const patch = events.find((e) => e.type === 'board.published' && e.input.content === 'patch A')
    assert.equal(patch.batchId, answer.batch)
    assert.equal(original.batches[2].triggers[0].postId, patch.postId)
    assert.equal(events.filter((e) => e.type === 'member.completed').length, 5)
  },
)

test('A failed check completes a native batch and an execution failure alerts the Leader', async (t) => {
  const { call, activate, listTools } = await connect(t)
  await call('playbook_activate', activate)
  const assign = () => call('post_message', { receivers: ['reviewer'], content: 'Check export' })
  const { native } = await assign()
  const { instructions } = await call('playbook_join', { invitation: native[0].invitation }, 'child')
  const { tools } = await listTools()
  const next = tools.find((tool) => tool.name === 'playbook_next')
  for (const hint of [instructions, next.description]) {
    assert.match(hint, /result.*checks fail.*waiting for an answer/)
    assert.match(hint, /failure only.*execution error/)
  }

  const { batch } = await call('playbook_next', {}, 'child')
  const result = 'Export check failed. Requested changes.'
  await call('playbook_next', { batch, result }, 'child')
  const reviewer = async () => (await call('read_members')).members.find((m) => m.id === 'reviewer')
  assert.equal((await reviewer()).lastResult, result)
  assert.doesNotMatch((await call('playbook_wait')).notices.join(' '), /reviewer failed/)

  await assign()
  const retry = await call('playbook_next', {}, 'child')
  await call('playbook_next', { batch: retry.batch, failure: 'Cannot open patch' }, 'child')
  assert.match((await call('playbook_wait')).notices.join(' '), /reviewer failed.*Cannot open patch/)
  assert.match((await reviewer()).failure, /Cannot open patch/)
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
      runners: new RunnerRegistry((member) => native.createRunner(member)),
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
    run.sendMessage('main', { content: 'a', receivers: ['developer'] })
    await tick()
    const old = await joinMember('one', native.bindings()[0].invitation)
    await advance(89_999)
    assert.ok((await old('post_message', { kind: 'progress', content: 'late' })).isError)
    await advance(1)
    assert.equal(state().fault.reason, 'pickup-timeout')
    assert.equal(state().current, undefined)
    native.recover('developer', state().fault.id)
    run.sendMessage('main', { content: 'b', receivers: ['developer'] })
    await tick()
    const active = await joinMember('two', native.bindings()[0].invitation)
    await advance(89_999)
    const { batch } = JSON.parse((await active('playbook_next')).content[0].text)
    await advance(630_000)
    const inspect = async () => JSON.parse((await active('read_members')).content[0].text)
    assert.match((await inspect()).reminder, /post_message/)
    assert.equal((await inspect()).reminder, undefined)
    await advance(1_169_999)
    assert.ok(!(await active('post_message', { kind: 'progress', content: 'running' })).isError)
    await advance(1_799_999)
    assert.ok(state().current)
    assert.ok(!(await active('playbook_next')).isError)
    await advance(1)
    assert.equal(state().fault.reason, 'stalled')
    native.recover('developer', state().fault.id)
    for (const call of [old, active]) {
      assert.ok((await call('post_message', { topic: 'changes.ready', content: 'stale' })).isError)
      assert.ok((await call('post_message', { receivers: ['main'], content: 'late' })).isError)
      assert.ok((await call('playbook_next', { batch, result: 'late' })).isError)
      assert.ok((await call('post_message', { kind: 'progress', content: 'late' })).isError)
    }
    assert.deepEqual(
      run.board.list('main').messages.map((m) => m.preview),
      ['a', 'b', 'running'],
    )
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
  const { message: post } = await call('post_message', {
    kind: 'progress',
    content: 'Checking requirements',
  })
  assert.equal(post.sender, 'main')
  assert.equal(post.role, 'leader')
  assert.equal(post.kind, 'progress')
  assert.equal(new Date(post.createdAt).toISOString(), post.createdAt)
  await assert.rejects(call('post_message'))
  await assert.rejects(call('post_message', { batch: 'other', content: 'forged' }))
  assert.deepEqual((await call('read_members')).native, [])
  const { native } = await call('post_message', { receivers: ['developer@api'], content: 'Build' })
  const child = await connect(t, 'child')
  await child.call('playbook_join', { invitation: native[0].invitation })
  const { batch } = await child.call('playbook_next')
  await assert.rejects(child.call('post_message', { kind: 'progress', content: '' }))
  await assert.rejects(
    child.call('playbook_resolve_loop', { id: 'held', action: 'stop' }),
    /No active Playbook/,
  )
  await assert.rejects(call('playbook_resolve_loop', { id: 'missing', action: 'resume' }))
  const report = await child.call('post_message', {
    kind: 'progress',
    content: 'Checking implementation',
  })
  assert.equal(report.message.sender, 'developer@api')
  assert.equal(report.message.role, 'developer')
  const filters = { sender: 'developer@api', kind: 'progress' }
  const { messages } = await call('read_messages', filters)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].id, report.message.id)
  assert.match(messages[0].preview, /Checking implementation/)
  assert.ok(!('content' in messages[0]))
  assert.deepEqual(
    (await child.call('read_messages', { role: 'developer', query: 'Checking' })).messages,
    messages,
  )
  assert.deepEqual((await call('read_messages', { ids: [messages[0].id] })).messages[0], report.message)
  assert.equal((await call('read_messages', { kind: 'message' })).messages.length, 1)
  const status = await call('playbook_wait', { seconds: 0 })
  assert.deepEqual(status, { busy: true, notices: [], native: [], loops: [] })
  const details = await call('read_members')
  assert.deepEqual(
    details.native.map((m) => m.role),
    ['developer@api'],
  )
  assert.ok(details.members[1].lastProgressAt)
  await call('playbook_exit')
})

test(
  'wait keeps held handoffs visible after the Leader collects the notice',
  { timeout: 15000 },
  async (t) => {
    const { call, activate } = await connect(t)
    await call('playbook_activate', activate)
    const { native } = await call('post_message', { receivers: ['developer'], content: 'start' })
    const dev = await connect(t, 'dev')
    const review = await connect(t, 'review')
    await dev.call('playbook_join', { invitation: native[0].invitation })
    for (let i = 0; i < 5; i++) {
      const { batch } = await dev.call('playbook_next')
      const { message } = await dev.call('post_message', { topic: 'changes.ready', content: 'patch' })
      await dev.call('playbook_next', { batch, result: 'ready' })
      const wait = await call('playbook_wait', { seconds: 0 })
      if (i === 4) {
        assert.equal(wait.loops.length, 1)
        const [loop] = wait.loops
        assert.equal(loop.postId, message.id)
        assert.match(wait.notices.join(' '), /SUSPECTED_LOOP/)
        assert.deepEqual(await call('playbook_wait', { seconds: 0 }), {
          busy: false,
          notices: [],
          native: [],
          loops: [loop],
        })
        await call('playbook_resolve_loop', { id: loop.id, action: 'stop' })
        assert.deepEqual((await call('playbook_wait', { seconds: 0 })).loops, [])
        break
      }
      if (i === 0) await review.call('playbook_join', { invitation: wait.native[0].invitation })
      const work = await review.call('playbook_next')
      await review.call('post_message', { topic: 'reviews.changes_requested', content: 'revise' })
      await review.call('playbook_next', { batch: work.batch, result: 'checked' })
    }
    await call('playbook_exit')
  },
)

test('Board tools page through matching progress and read full evidence beyond the preview', async (t) => {
  const { call, activate } = await connect(t)
  await call('playbook_activate', activate)
  const { message: first } = await call('post_message', { kind: 'progress', content: 'Checkpoint one' })
  await call('post_message', { kind: 'progress', content: 'Unrelated update' })
  const { message: last } = await call('post_message', {
    kind: 'progress',
    content: 'x'.repeat(9000) + 'Checkpoint two',
  })
  const filters = { query: 'checkpoint', sender: 'main', role: 'leader', limit: 1 }
  const recent = await call('read_messages', filters)
  assert.deepEqual(
    recent.messages.map((m) => m.id),
    [last.id],
  )
  assert.doesNotMatch(recent.messages[0].preview, /Checkpoint two/)
  assert.deepEqual((await call('read_messages', { ids: [last.id] })).messages[0], last)
  const older = await call('read_messages', { ...filters, before: recent.before })
  assert.deepEqual(
    older.messages.map((m) => m.id),
    [first.id],
  )
  assert.equal(older.after, first.id)
  const newer = await call('read_messages', { ...filters, after: older.after })
  assert.deepEqual(newer.messages, recent.messages)
  await assert.rejects(call('read_messages', { before: last.id, after: first.id }))
  await assert.rejects(call('read_messages', { limit: 51 }))
  await assert.rejects(call('read_messages', { member: 'main' }))
  await call('playbook_exit')
})

test('Leader frees a goal slot explicitly before adding another', async (t) => {
  const { call, activate } = await connect(t)
  writeFileSync(join(activate.cwd, '.agents/playbooks/patch-review/config.json'), '{"maxGoals":1}')
  await call('playbook_activate', activate)
  assert.equal((await call('read_members')).maxGoals, 1)
  const [goal] = (await call('read_goals')).goals
  await assert.rejects(
    call('write_goal', { action: 'add', text: 'extra' }),
    /GOAL_QUOTA_EXCEEDED.*maxGoals=1/,
  )
  assert.deepEqual((await call('read_goals')).goals, [goal])
  await call('write_goal', { action: 'complete', ...goal })
  const { goal: next } = await call('write_goal', { action: 'add', text: 'next' })
  await assert.rejects(call('write_goal', { action: 'complete', ...goal }), /UNKNOWN_GOAL/)
  assert.deepEqual((await call('read_goals')).goals, [next])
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
    call('post_message', { receivers: ['developer@api'], content: 'Fix' }),
    /maxMembers=0/,
  )
  await assert.rejects(call('playbook_cover', { role: 'developer' }), /reason/)
  await assert.rejects(call('playbook_cover', { role: 'developer', reason: '  ' }), /reason/)
  assert.equal((await call('read_members')).covering, undefined)
  const dev = await call('playbook_cover', { role: 'developer', reason: '  maxMembers=0  ' })
  assert.match(dev.instructions, /covering developer/)
  assert.match(dev.instructions, /changes.ready/)
  assert.equal(
    (await call('read_members', { includeInstructions: true })).instructions,
    dev.instructions,
  )
  const { message: post } = await call('post_message', { topic: 'changes.ready', content: 'candidate' })
  assert.equal(post.sender, 'main')
  assert.equal(post.role, 'developer')
  const status = await call('playbook_wait', { seconds: 0 })
  assert.deepEqual(status.loops, [])
  assert.match(status.notices.join(' '), /reviewer/)
  const details = await call('read_members')
  assert.equal(details.maxMembers, 0)
  assert.equal(details.covering, 'developer')
  assert.ok(!('remaining' in details) && !('paused' in details))
  assert.deepEqual(
    details.members.map((m) => [m.id, m.role]),
    [['main', 'developer']],
  )
  await call('playbook_cover', { role: 'leader' })
  const restored = await call('read_members', { includeInstructions: true })
  assert.equal(restored.covering, undefined)
  assert.equal(restored.instructions, playbook.instructions)
  assert.equal((await call('read_messages', { ids: [post.id] })).messages[0].role, 'developer')
  await call('playbook_exit')
})

test('a full Playbook forwards an unmatched subscription without changing roles', async (t) => {
  const { call, activate } = await connect(t)
  writeFileSync(join(activate.cwd, '.agents/playbooks/patch-review/config.json'), '{"maxMembers":1}')
  await call('playbook_activate', activate)
  const job = await call('post_message', { receivers: ['developer@api'], content: 'Fix' })
  const child = await connect(t, 'api')
  await child.call('playbook_join', { invitation: job.native[0].invitation })
  await child.call('playbook_next')
  await assert.rejects(child.call('playbook_cover', { role: 'reviewer' }), /No active Playbook/)
  await child.call('post_message', { topic: 'changes.ready', content: 'patch' })
  const status = await call('playbook_wait')
  assert.equal((await call('read_members')).covering, undefined)
  assert.match(status.notices.join(' '), /MEMBER_QUOTA_EXCEEDED.*Playbook maxMembers=1/)
  await assert.rejects(
    call('post_message', { receivers: ['developer@ui'], content: 'Fix UI' }),
    /MEMBER_QUOTA_EXCEEDED.*Playbook maxMembers=1.*developer@api.*playbook_cover/,
  )
  await call('playbook_cover', { role: 'developer', reason: 'Developer backend unavailable' })
  await call('playbook_cover', { role: 'leader' })
  const restored = await call('read_members')
  assert.equal(restored.covering, undefined)
  assert.deepEqual(
    restored.members.map((m) => m.id),
    ['main', 'developer@api'],
  )
  assert.match(status.notices.join(' '), /reviewer/)
  await call('playbook_exit')
})

test('Playbook owns the role limit and checks member addresses', async (t) => {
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
  await assert.rejects(call('post_message', { receivers: ['developer@'], content: 'bad' }), /Unknown/)
  const { native } = await call('post_message', { receivers: ['developer@api'], content: 'Build' })
  assert.equal(native[0].model, 'fast')
  await assert.rejects(
    call('post_message', { receivers: ['developer@ui'], content: 'Fix' }),
    /maxMembers=1/,
  )
  await call('post_message', { receivers: ['developer@api'], content: 'Continue' })
  assert.equal((await call('read_members')).members.length, 2)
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
    const delegate = (name, task) =>
      call('post_message', { receivers: ['developer@' + name], content: task })
    const a = await delegate('api', 'Build API')
    const b = await delegate('ui', 'Build UI')
    assert.equal(a.message.receivers[0], 'developer@api')
    assert.equal(b.message.receivers[0], 'developer@ui')
    const invitation = a.native[0].invitation
    await api.call('playbook_join', { invitation })
    await ui.call('playbook_join', {
      invitation: b.native.find((m) => m.role === b.message.receivers[0]).invitation,
    })
    const first = await api.call('playbook_next')
    const joined = (await api.call('read_members')).members.find((m) => m.id === a.message.receivers[0])
    const second = await ui.call('playbook_next')
    assert.ok(first.input.includes(a.message.id))
    assert.ok(second.input.includes(b.message.id))
    await assert.rejects(ui.call('post_message', { batch: first.batch, content: 'forged' }))
    await ui.call('post_message', { kind: 'progress', content: 'UI checkpoint' })
    const { message: report } = await api.call('post_message', {
      kind: 'progress',
      content: 'API checkpoint',
    })
    const {
      message: { id: questionId },
    } = await api.call('post_message', { receivers: ['main'], content: 'Which version?' })
    await call('post_message', { replyTo: questionId, content: 'v3' })
    const { message: post } = await ui.call('post_message', {
      topic: 'changes.ready',
      content: 'UI patch',
    })
    assert.equal(post.sender, 'developer@ui')
    const review = await connect(t, 'review')
    const bindings = (await call('playbook_wait')).native
    await review.call('playbook_join', {
      invitation: bindings.find((m) => m.role === 'reviewer').invitation,
    })
    const check = await review.call('playbook_next')
    assert.match(check.input, /developer@ui/)
    const { message: reply } = await review.call('post_message', {
      topic: 'reviews.changes_requested',
      content: 'new test',
    })
    await delegate('api', 'Continue')
    await api.close()
    const snapshot = await call('read_members')
    const lost = snapshot.members.find((m) => m.id === a.message.receivers[0])
    assert.equal(lost.fault.reason, 'disconnected')
    assert.equal(lost.fault.batchId, first.batch)
    assert.equal(lost.pending, 3)
    const other = snapshot.members.find((m) => m.id === b.message.receivers[0])
    assert.equal(other.pending, 0)
    assert.ok(other.current.progressAt)
    assert.ok(!snapshot.native.some((m) => m.role === 'developer'))
    const restore = {
      member: a.message.receivers[0],
      faultId: lost.fault.id,
      childStopped: true,
      effectsChecked: true,
    }
    await assert.rejects(ui.call('playbook_recover', restore), /No active Playbook/)
    await assert.rejects(call('playbook_recover', { ...restore, effectsChecked: false }))
    await assert.rejects(call('playbook_recover', { ...restore, faultId: 'stale' }), /current settled/)
    const recovered = await call('playbook_recover', restore)
    await assert.rejects(call('playbook_recover', restore), /faulted native/)
    const replacement = recovered.native.find((m) => m.role === a.message.receivers[0])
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
    assert.equal(
      (await call('read_messages', { ids: [report.id] }, 'new-child')).messages[0].content,
      'API checkpoint',
    )
    const next = await call('playbook_next', {}, 'new-child')
    const active = (await call('read_members', {}, 'new-child')).members.find(
      (m) => m.id === a.message.receivers[0],
    )
    assert.equal(active.joinedAt, joined.joinedAt)
    assert.ok(active.lastWakeAt > joined.lastWakeAt)
    for (const m of (await call('read_messages', { receiver: 'developer@api' })).messages.slice(-2))
      assert.ok(next.input.includes(m.id))
    assert.doesNotMatch(next.input, /Build API/)
    assert.equal(
      (await call('read_messages', { ids: [reply.id] }, 'new-child')).messages[0].sender,
      'reviewer',
    )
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
    const member = summary.roles.find((m) => m.id === a.message.receivers[0])
    assert.equal(member.role, 'developer')
    assert.equal(member.session, 'new-child')
    assert.equal(member.failed, 1)
    assert.equal(member.fault, undefined)
    assert.deepEqual(member.watch, ['reviews.changes_requested'])
    assert.equal(summary.batches.find((m) => m.batchId === first.batch).fault, 'disconnected')
    assert.ok(summary.batches.find((m) => m.batchId === second.batch).progressAt)
    assert.deepEqual(
      summary.batches.filter((m) => m.triggers.some((t) => t.postId === reply.id)).map((m) => m.role),
      [a.message.receivers[0]],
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
    const job = await call('post_message', { receivers: ['developer@api'], content: 'Build' })
    const ticket = job.native[0].invitation
    await old.call('playbook_join', { invitation: ticket })
    const { batch } = await old.call('playbook_next')
    const original = (await call('read_members')).members[1]
    await refuse()
    const { message: post } = await old.call('post_message', { topic: 'changes.ready', content: 'A' })
    const invitation = (await call('playbook_wait')).native.find((m) => m.role === 'reviewer').invitation
    await reviewer.call('playbook_join', { invitation })
    await reviewer.call('playbook_next')
    const {
      message: { id: questionId },
    } = await old.call('post_message', { receivers: ['main'], content: 'What else?' })
    assert.ok((await old.call('playbook_next', { batch, result: 'asked' })).idle)
    assert.ok((await call('playbook_wait')).notices.some((n) => n.includes(questionId)))
    const answer = await call('post_message', { replyTo: questionId, content: 'Tests' })
    assert.equal(answer.native.find((m) => m.role === candidate.member).state, 'idle')
    await refuse()
    const follow = await old.call('playbook_next')
    assert.ok(follow.input.includes(answer.message.id))
    assert.ok((await old.call('playbook_next', { batch: follow.batch, result: 'checked' })).idle)
    assert.deepEqual((await call('read_members')).releasable, [candidate])
    await refuse({ ...candidate, thread: 'peer' })
    await assert.rejects(reviewer.call('playbook_release', candidate), /No active Playbook/)
    assert.deepEqual(await call('playbook_release', candidate), {
      released: candidate.member,
      thread: 'old',
    })
    await refuse()
    await assert.rejects(
      old.call('post_message', { receivers: ['main'], content: 'late' }),
      /No active membership/,
    )
    await assert.rejects(
      old.call('post_message', { topic: 'changes.ready', content: 'old' }),
      /No active membership/,
    )
    const status = await call('read_members')
    assert.deepEqual(status.releasable, [])
    assert.deepEqual(
      status.native.map((m) => m.role),
      ['reviewer'],
    )
    assert.equal(status.members[1].lastResult, 'checked')
    const waiting = call('playbook_wait')
    await reviewer.call('post_message', { topic: 'reviews.changes_requested', content: 'Fix A' })
    const fresh = (await waiting).native.find((m) => m.role === candidate.member)
    assert.ok(fresh.invitation && fresh.invitation !== ticket)
    await assert.rejects(call('playbook_join', { invitation: ticket }, 'unused'), /claimed/)
    assert.equal(fresh.resumeThread, 'old')
    const joined = await call('playbook_join', { invitation: fresh.invitation }, 'new')
    assert.ok(joined.instructions.includes(questionId))
    assert.equal((await call('read_messages', { ids: [post.id] }, 'new')).messages[0].content, 'A')
    await old.close()
    const next = await call('playbook_next', {}, 'new')
    assert.match(next.input, /reviews.changes_requested/)
    assert.doesNotMatch(next.input, /Build/)
    const current = (await call('read_members')).members[1]
    assert.equal(current.joinedAt, original.joinedAt)
    assert.equal(current.identity, original.identity)
    assert.equal((await call('read_members')).members[1].fault, undefined)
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
  const { native } = await call('post_message', { receivers: ['developer'], content: 'Inspect' })
  await child.call('playbook_join', { invitation: native[0].invitation })
  const { batch } = await child.call('playbook_next')
  assert.ok((await child.call('playbook_next', { batch, result: 'Done' })).idle)
  await call('playbook_wait')
  await child.close()
  const idle = await call('read_members')
  assert.equal(idle.members[1].lastResult, 'Done')
  assert.equal(idle.members[1].phase, 'idle')
  assert.equal(idle.members[1].fault, undefined)
  assert.deepEqual(idle.releasable, [])
  assert.deepEqual(idle.native, [])
  assert.deepEqual((await call('playbook_wait', { seconds: 0 })).notices, [])
  const follow = await call('post_message', { receivers: ['developer'], content: 'Continue' })
  const { invitation, resumeThread } = follow.native[0]
  assert.equal(resumeThread, 'idle')
  const restored = await call('playbook_join', { invitation }, resumeThread)
  assert.doesNotMatch(restored.instructions, /Fresh session/)
  const next = await call('playbook_next', {}, resumeThread)
  assert.ok(next.input.includes(follow.message.id))
  await call('playbook_exit')
})

test('A disconnect after redispatch still faults a parked child before pickup', async (t) => {
  const { call, activate } = await connect(t)
  const child = await connect(t, 'parked')
  await call('playbook_activate', activate)
  const delegate = (task) => call('post_message', { receivers: ['developer@api'], content: task })
  const { native } = await delegate('Inspect')
  await child.call('playbook_join', { invitation: native[0].invitation })
  const { batch } = await child.call('playbook_next')
  assert.ok((await child.call('playbook_next', { batch, result: 'Done' })).idle)
  await delegate('Continue')
  await child.close()
  const { members } = await call('read_members')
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
    const { native } = await call('post_message', { receivers: ['developer'], content: 'Fix' })
    const invitation = native[0].invitation
    await child.call('playbook_join', { invitation })
    await child.call('playbook_next')
    await child.close()
    const failed = await call('playbook_wait')
    assert.equal(failed.native[0].state, 'faulted')
    assert.equal(failed.native[0].role, 'developer')
    assert.match(failed.notices.join(' '), /disconnected/)
    assert.match((await call('read_members')).members[1].failure, /disconnected/)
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
    writeFileSync(path, readFileSync(path, 'utf8').replace('watch: [reviews.changes_requested]', ''))
    const { native } = await call('playbook_activate', activate)
    assert.deepEqual(native, [])
    const { native: assigned } = await call('post_message', {
      receivers: ['developer'],
      content: 'Investigate',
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
    const follow = await call('post_message', { receivers: ['developer'], content: 'Implement' })
    assert.deepEqual(
      follow.native.find((m) => m.role === 'developer'),
      { role: 'developer', thread: 'dev', state: 'idle' },
    )
    assert.ok((await child.call('playbook_next')).input.includes(follow.message.id))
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
        .replace('watch: [reviews.approved]', 'watch: [operations.mr_created, reviews.reported]'),
    )
    for (const role of ['architect', 'verifier', 'shipper']) {
      const member = join(dir, 'roles', role)
      mkdirSync(member)
      const subscription = role === 'verifier' ? 'watch: [changes.ready]' : ''
      writeFileSync(
        join(member, 'ROLE.md'),
        `---\ndescription: Act as ${role}.\n${subscription}\n---\nComplete the assignment.`,
      )
    }
    writeFileSync(join(dir, 'roles/shipper/config.json'), '{"model":"fast"}')
    assert.deepEqual((await call('playbook_activate', activate)).native, [])
    const developer = await connect(t, 'developer')
    const shipper = await connect(t, 'shipper')
    for (const [member, task, child] of [
      ['developer', 'Fix a typo', developer],
      ['shipper', 'Open an MR', shipper],
    ]) {
      const { native } = await call('post_message', { receivers: [member], content: task })
      assert.deepEqual(
        native.map((m) => m.role),
        [member],
      )
      assert.equal(native[0].model, member === 'shipper' ? 'fast' : undefined)
      await child.call('playbook_join', { invitation: native[0].invitation })
      const work = await child.call('playbook_next')
      if (member === 'shipper') {
        await child.call('post_message', { topic: 'operations.mr_created', content: 'MR 1' })
        assert.match((await call('playbook_wait')).notices.join(' '), /operations.mr_created/)
      }
      assert.ok((await child.call('playbook_next', { batch: work.batch, result: 'done' })).idle)
      const status = await call('playbook_wait')
      assert.deepEqual(status.native, [])
      assert.equal((await call('read_members')).members.length, member === 'developer' ? 2 : 3)
    }
    const review = await connect(t, 'reviewer')
    const start = await call('post_message', {
      receivers: ['reviewer'],
      content: 'Background review of MR 1 at revision A',
    })
    assert.deepEqual(
      start.native.map((m) => m.role),
      ['reviewer'],
    )
    await review.call('playbook_join', { invitation: start.native[0].invitation })
    const batch = await review.call('playbook_next')
    const next = await call('post_message', { receivers: ['developer'], content: 'Investigate task B' })
    assert.deepEqual(
      next.native.filter((m) => m.state === 'idle').map((m) => m.role),
      ['developer'],
    )
    const other = await developer.call('playbook_next')
    assert.ok(other.input.includes(next.message.id))
    assert.deepEqual((await call('playbook_wait', { seconds: 0 })).notices, [])
    const { message: posted } = await review.call('post_message', {
      topic: 'reviews.reported',
      content: 'MR 1, revision A: incorrect label',
    })
    const done = review.call('playbook_next', { batch: batch.batch, result: 'reported' })
    const update = await call('playbook_wait', { seconds: 0 })
    assert.match(update.notices.join(' '), /reviews.reported/)
    const report = (await call('read_messages', { ids: [posted.id] })).messages[0]
    assert.match(report.content, /MR 1, revision A/)
    assert.deepEqual((await call('playbook_wait', { seconds: 0 })).notices, [])
    assert.equal(update.members, undefined)
    const current = (await call('read_members')).members.find((m) => m.id === 'developer')
    assert.equal(current.phase, 'running')
    assert.equal(current.pending, 0)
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
    await call('write_goal', { action: 'add', text: 'Export API' })
    const job = await call('post_message', { receivers: ['developer@api'], content: 'Add export' })
    assert.deepEqual(job.native, [])
    assert.equal(job.message.receivers[0], 'developer@api')
    const blocked = await call('playbook_wait')
    const [q] = (await call('read_messages', { receiver: 'main' })).messages
    const questionId = q.id
    assert.equal(q.sender, job.message.receivers[0], JSON.stringify(blocked))
    await call('post_message', { replyTo: questionId, content: 'CSV' })
    const pending = await call('playbook_wait')
    assert.deepEqual(
      pending.native.map((m) => m.role),
      ['reviewer'],
    )
    const reviewer = await connect(t, 'reviewer')
    await reviewer.call('playbook_join', { invitation: pending.native[0].invitation })
    const posts = await reviewer.call('read_messages', { query: 'patch 1' })
    assert.equal(posts.messages[0].sender, job.message.receivers[0])
    await call('playbook_exit')
  },
)

test(
  'After a failed ACP turn only a new batch reconnects to the original session',
  { timeout: 20000 },
  async (t) => {
    const { call, activate } = await connect(t, 'leader', true)
    await call('playbook_activate', activate)
    const delegate = (task) => call('post_message', { receivers: ['developer@api'], content: task })
    await delegate('fail this turn')
    const failed = await call('playbook_wait')
    assert.match(failed.notices.join(' '), /developer@api failed.*Check side effects/)
    assert.deepEqual((await call('read_messages', { receiver: 'main' })).messages, [])
    const before = (await call('read_members')).members
    await delegate('new assignment')
    const next = await call('playbook_wait')
    assert.equal(
      (await call('read_messages', { receiver: 'main' })).messages[0].sender,
      'developer@api',
      JSON.stringify(next),
    )
    const after = (await call('read_members')).members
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
  await call('post_message', { receivers: ['developer'], content: 'Do not run with another model' })
  const result = await call('playbook_wait')
  assert.match(result.notices.join(' '), /could not select ACP model unavailable/)
  assert.match((await call('read_members')).members[1].failure, /could not select ACP model unavailable/)
  assert.deepEqual((await call('read_messages', { receiver: 'main' })).messages, [])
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
    'post_message',
    'mcp__teamwork_leader__post_message',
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
  assert.deepEqual((await call('read_messages')).messages, [])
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
  } = await call('post_message', { receivers: ['developer'], content: 'Fix export' })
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
  const { message: post } = await call('post_message', { kind: 'progress', content: 'Checked headers' })
  await call('post_message', { receivers: ['developer@api'], content: 'Fix export' })
  hooks(activate.cwd, 'root')()
  const other = await connect(t, 'root', false, 'off', activate.cwd)
  await assert.rejects(
    other.call('playbook_activate', { ...activate, goal: 'Rejected' }),
    /already active/,
  )
  await assert.rejects(other.call('read_messages'), /No active Playbook/)
  await close()
  const reopened = await other.call('playbook_activate', { ...activate, goal: 'Check dates' })
  assert.notEqual(reopened.activation, first.activation)
  assert.deepEqual(reopened.native, [])
  assert.deepEqual(
    (await other.call('read_goals')).goals.map((g) => g.text),
    [activate.goal, 'Check dates'],
  )
  assert.deepEqual(
    (await other.call('read_messages', { kind: 'progress' })).messages.map((m) => m.id),
    [post.id],
  )
  assert.deepEqual((await other.call('read_messages', { ids: [post.id] })).messages[0], post)
  await other.call('playbook_exit')
  assert.ok(!existsSync(join(activate.cwd, '.teamwork/sessions/codex/root/events.jsonl')))
})

test('a resumed Main offers the old child a fresh invitation only on demand', async (t) => {
  const root = await connect(t, 'root', false, 'off')
  const { activate } = root
  const task = { receivers: ['developer@api'], content: 'First task' }
  await root.call('playbook_activate', activate)
  const [first] = (await root.call('post_message', task)).native
  await root.call('playbook_join', { invitation: first.invitation }, 'child')
  const previous = await root.call('playbook_next', {}, 'child')
  await root.close()
  const { call } = await connect(t, 'root', false, 'off', activate.cwd)
  assert.deepEqual((await call('playbook_list', { cwd: activate.cwd })).boards, ['patch-review'])
  assert.deepEqual((await call('playbook_list', { cwd: activate.cwd }, 'other')).boards, [])
  assert.deepEqual((await call('playbook_activate', activate)).native, [])
  const [next] = (await call('post_message', { ...task, content: 'Check effects' })).native
  assert.equal(next.resumeThread, 'child')
  assert.equal(next.model, undefined)
  const ui = (await call('post_message', { ...task, receivers: ['developer@ui'] })).native.find(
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
  assert.match(batch.input, /read_messages/)
  assert.doesNotMatch(batch.input, /First task/)
  await call('playbook_exit')
  await call('playbook_activate', activate)
  const [fallback] = (await call('post_message', task)).native
  assert.equal(fallback.resumeThread, 'child')
  const fresh = await call('playbook_join', { invitation: fallback.invitation }, 'new-child')
  assert.match(fresh.instructions, /Fresh session/)
  await call('playbook_exit')
  await call('playbook_activate', activate)
  assert.equal((await call('post_message', task)).native[0].resumeThread, 'new-child')
  await call('playbook_exit')
})

for (const unavailable of [false, true])
  test(
    'ACP restores a member across processes, missing session: ' + unavailable,
    { timeout: 20000 },
    async (t) => {
      const first = await connect(t, 'root', true, 'off')
      const { activate } = first
      const job = { receivers: ['developer@api'], content: 'Inspect' }
      await first.call('playbook_activate', activate)
      await first.call('post_message', job)
      const status = await first.call('playbook_wait')
      assert.equal(
        (await first.call('read_messages', { receiver: 'main' })).messages[0].sender,
        'developer@api',
        JSON.stringify(status),
      )
      await first.close()
      const { call } = await connect(t, 'root', false, 'off', activate.cwd)
      if (unavailable) {
        const file = join(activate.cwd, '.teamwork/config.json')
        const config = JSON.parse(readFileSync(file, 'utf8'))
        config.harnesses.script.push('--missing')
        writeFileSync(file, JSON.stringify(config))
      }
      await call('playbook_activate', activate)
      await call('post_message', { ...job, content: 'Verify resume' })
      const result = await call('playbook_wait')
      const settled = result.busy ? await call('playbook_wait') : result
      assert.equal(
        (await call('read_messages', { receiver: 'main' })).messages.at(-1).preview,
        unavailable ? 'fresh' : 'restored',
        JSON.stringify(settled),
      )
      await call('playbook_exit')
    },
  )

test('a released thread can rejoin only its own member with a new invitation', async (t) => {
  const { call, activate } = await connect(t)
  const first = await connect(t, 'worker')
  await call('playbook_activate', activate)
  const delegate = (name) =>
    call('post_message', { receivers: ['developer@' + name], content: 'Inspect' })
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

test('Codex 0.4 binds sender, delivers a message without a topic and restores context without replay', async (t) => {
  const { call, activate } = await connect(t)
  const { call: dev } = await connect(t, 'child-1')
  const active = await call('playbook_activate', activate)
  assert.match(active.instructions, /post_message/)
  const { goal } = await call('write_goal', { action: 'add', text: 'confirm export' })
  assert.equal((await call('read_goals')).goals.length, 2)
  await call('write_goal', { action: 'complete', ...goal })
  await assert.rejects(call('board_members'), /tool/i)
  await assert.rejects(call('playbook_status'), /tool/i)
  await assert.rejects(call('read_msgs'), /tool/i)
  await assert.rejects(call('send_msg', { content: 'obsolete' }), /tool/i)
  await assert.rejects(call('post_message', { sender: 'fake', content: 'test' }))
  const { message, native } = await call('post_message', {
    content: 'Implement',
    receivers: ['developer@api'],
    task: 'export',
  })
  await dev('playbook_join', { invitation: native[0].invitation })
  const work = await dev('playbook_next')
  assert.ok(work.input.includes(message.id))
  assert.equal((await dev('read_messages', { ids: [message.id] })).messages[0].content, 'Implement')
  await assert.rejects(dev('write_goal', { action: 'add', text: 'no' }), /Leader/)
  const { message: reply } = await dev('post_message', { content: 'ready?', replyTo: message.id })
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
  assert.equal((await call('read_members')).native.length, 0)
  await call('playbook_exit')
})

test('Codex 0.4 connects a message-only ACP seat', { timeout: 20000 }, async (t) => {
  const { call, activate } = await connect(t, 'leader', true)
  const config = join(activate.cwd, '.teamwork/config.json')
  const host = JSON.parse(readFileSync(config, 'utf8'))
  host.harnesses.script[1] = fileURLToPath(new URL('../../dsh/test/acp-fixture.mjs', import.meta.url))
  writeFileSync(config, JSON.stringify(host))
  await call('playbook_activate', activate)
  await call('post_message', { receivers: ['developer'], kind: 'question', content: 'inspect' })
  const result = await call('playbook_wait')
  const { messages } = await call('read_messages', { receiver: 'main', kind: 'answer' })
  assert.equal(messages[0]?.preview, 'checked', JSON.stringify(result))
  await call('playbook_exit')
})
