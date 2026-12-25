import test from 'node:test'
import { execSync } from 'node:child_process'
import { CodexClient } from '../dist/client.js'
import { CodexMainClient } from '../dist/main.js'
import { summarize } from '@compforge/teamwork'
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

test('health only reads the bound Codex thread without loading turns or starting work', async () => {
  const client = new CodexClient({ run: { role: () => ({ config: {} }) }, id: 'dev' }, '/project')
  const { probe, kind } = client.probes[0]
  assert.equal(kind, 'health')
  const signal = new AbortController().signal
  assert.equal((await probe(signal)).status, 'Unknown')
  client.threadId = 'bound'
  for (const [type, status, reason] of [
    ['active', 'True', 'ThreadActive'],
    ['idle', 'True', 'ThreadIdle'],
    ['systemError', 'False', 'ThreadSystemError'],
    ['notLoaded', 'Unknown', 'ThreadNotLoaded'],
  ]) {
    client.server = {
      async request(method, params, timeout, abort) {
        assert.equal(method, 'thread/read')
        assert.deepEqual(params, { threadId: 'bound', includeTurns: false })
        assert.equal(abort, signal)
        return { thread: { id: 'bound', status: { type } } }
      },
    }
    assert.deepEqual(await probe(signal), { status, reason })
  }
})

test('Codex counts quiet checks, ignoring sleep and activity from other turns', async (t) => {
  const updates = []
  const started = Promise.withResolvers()
  const run = { role: () => ({ config: {} }), released: t.mock.fn() }
  const client = new CodexClient({ run, id: 'developer' }, '/project')
  // Exercise the driver with a bound App Server and manually advance its periodic checks.
  client.threadId = 'thread'
  client.server = {
    async request(method) {
      if (method === 'mcpServerStatus/list') return { data: [] }
      if (method === 'turn/start') return { turn: { id: 'turn', status: 'inProgress' } }
      assert.equal(method, 'turn/interrupt')
    },
    async close() {},
  }
  let check
  t.mock.method(globalThis, 'setInterval', (callback, ms) => {
    assert.equal(ms, 30_000)
    check = callback
  })
  t.mock.timers.enable({ apis: ['Date'] })
  const result = client.run({
    input: 'work',
    signal: new AbortController().signal,
    ready: started.resolve,
    activity: (...args) => updates.push(args),
  })
  await started.promise
  const event = { threadId: 'thread', turnId: 'turn' }
  t.mock.timers.tick(8 * 3600_000)
  check()
  client.receive('item/started', { ...event, item: { type: 'commandExecution', command: 'private' } })
  for (let i = 0; i < 59; i++) check()
  client.receive('item/agentMessage/delta', { ...event, delta: 'private' })
  for (let i = 0; i < 59; i++) check()
  client.receive('item/started', { ...event, turnId: 'other', item: { type: 'webSearch' } })
  client.receive('item/agentMessage/delta', { ...event, threadId: 'other' })
  assert.deepEqual(updates, [
    ['tool', 'commandExecution'],
    ['model', undefined],
  ])
  await Promise.resolve()
  assert.equal(run.released.mock.callCount(), 0)
  check()
  await assert.rejects(result, { reason: 'stalled' })
})

test('Main keeps only the latest due heartbeat per team and drains before idle', async () => {
  const due = new Set(['a', 'b'])
  const main = new CodexMainClient((name) => due.has(name))
  const signal = new AbortController().signal
  for (const [playbook, input] of [
    ['a', 'old'],
    ['b', 'obsolete'],
    ['a', 'latest'],
  ])
    await main.run({ playbook, input, signal, heartbeat: true, deliveryId: input })
  due.delete('b')
  const check = { seconds: 0, signal, busy: () => true }
  assert.deepEqual(await main.wait(check), {
    status: 'updated',
    notices: [{ playbook: 'a', text: 'latest' }],
  })
  assert.deepEqual(await main.wait(check), { status: 'timeout' })
  await main.run({ playbook: 'a', input: 'complete', signal, heartbeat: false, deliveryId: 'done' })
  assert.deepEqual(await main.wait({ ...check, busy: () => false }), {
    status: 'updated',
    notices: [{ playbook: 'a', text: 'complete' }],
  })
})

test('Main drops only expired idle notices before blocking and after a wakeup', async () => {
  const main = new CodexMainClient(() => false)
  const signal = new AbortController().signal
  const busy = () => true
  const send = (playbook, input, idleSignal) =>
    main.run({ playbook, input, idleSignal, signal, heartbeat: false, deliveryId: input })
  const old = new AbortController()
  await send('a', 'old idle', old.signal)
  old.abort()
  const waiting = main.wait({ seconds: 45, signal, busy })
  const stale = new AbortController()
  const delivery = send('a', 'superseded idle', stale.signal)
  queueMicrotask(() => stale.abort())
  await delivery
  await send('b', 'current idle', new AbortController().signal)
  assert.deepEqual(await waiting, {
    status: 'updated',
    notices: [{ playbook: 'b', text: 'current idle' }],
  })
  await send('a', 'old idle', old.signal)
  await send('a', 'system:idle')
  await send('a', 'member failed')
  assert.deepEqual(await main.wait({ seconds: 0, signal, busy }), {
    status: 'updated',
    notices: [
      { playbook: 'a', text: 'system:idle' },
      { playbook: 'a', text: 'member failed' },
    ],
  })
})

test('expired idle wakeups do not reset the wait deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const main = new CodexMainClient(() => false)
  const signal = new AbortController().signal
  const waiting = main.wait({ seconds: 45, signal, busy: () => true })
  t.mock.timers.tick(44_000)
  await main.run({
    playbook: 'a',
    input: 'expired',
    deliveryId: 'old',
    heartbeat: false,
    idleSignal: AbortSignal.abort(),
    signal,
  })
  await assert.rejects(main.wait({ seconds: 0, signal, busy: () => true }), /already pending/)
  t.mock.timers.tick(1000)
  assert.deepEqual(await waiting, { status: 'timeout' })
})

async function drain(call, notices = []) {
  for (let i = 0; i < 12; i++) {
    const result = await call('wait_updates', { seconds: 3 })
    if (result.status === 'idle') return call('read_members')
    if (result.status === 'updated') notices.push(...result.notices)
  }
  throw new Error('Member turns did not settle')
}
async function connect(t, id = 'first', acp = false, mode = 'full', existingHome) {
  const cwd = existingHome ?? mkdtempSync(join(tmpdir(), 'tw-codex-'))
  if (!existingHome) {
    cpSync('examples/patch-review', join(cwd, '.agents/playbooks/patch-review'), { recursive: true })
    const bin = join(cwd, 'bin')
    mkdirSync(bin, { recursive: true })
    const peer = join(bin, 'codex')
    cpSync(fileURLToPath(new URL('app-server.mjs', import.meta.url)), peer)
    chmodSync(peer, 0o755)
  }
  const plugin = resolve('dist/codex/plugins/teamwork')
  const config = JSON.parse(readFileSync(join(plugin, '.mcp.json'), 'utf8')).mcpServers.teamwork_leader
  const create = () => new Client({ name: 'codex-test', version: '1.0.0' })
  let client = create()
  const env = {
    HOME: cwd,
    TEAMWORK_OBSERVATION: mode,
    PATH: join(cwd, 'bin') + ':' + process.env.PATH,
  }
  if (acp) {
    mkdirSync(join(cwd, '.teamwork'))
    writeFileSync(
      join(cwd, '.teamwork/config.json'),
      JSON.stringify({
        harnesses: [
          {
            name: 'script',
            type: 'script',
            command: [
              process.execPath,
              fileURLToPath(new URL('../../acp/test/member.mjs', import.meta.url)),
            ],
          },
        ],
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
  call.close = () => client.close()
  call.restart = async () => {
    await client.close()
    client = create()
    await client.connect(new StdioClientTransport({ ...config, cwd: plugin, env }))
  }
  return {
    call,
    listTools: () => client.listTools(),
    close: () => client.close(),
    initialGoal: { action: 'upsert', playbook: 'patch-review', text: 'Export data', cwd },
  }
}

test('Codex opens one layered Playbook by name and reports the files in use', async (t) => {
  const { call, initialGoal } = await connect(t)
  const cwd = join(initialGoal.cwd, 'project')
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
  const args = { ...initialGoal, cwd }
  await assert.rejects(call('write_goal', { ...args, source: 'user' }), /source/)
  const { instructions } = await call('write_goal', args)
  assert.match(instructions, /maxGoals=2/)
  for (const layer of entries[0].layers) assert.ok(instructions.includes(layer.directory))
  await call.close()
  const log = join(initialGoal.cwd, '.teamwork/sessions/codex/first/events.jsonl')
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
  const { call, initialGoal } = await connect(t)
  const cwd = join(initialGoal.cwd, 'project')
  const authority = join(cwd, '.agents/playbooks/patch-review/authority')
  mkdirSync(authority, { recursive: true })
  writeFileSync(join(authority, 'consult.md'), 'Ask before publishing.')
  const manifest = join(initialGoal.cwd, '.agents/playbooks/patch-review/PLAYBOOK.md')
  const policy = 'Check the evidence. '.repeat(500) + 'Report outstanding risks.'
  writeFileSync(manifest, readFileSync(manifest, 'utf8').replace('---\n', '---\nextra: true\n') + policy)

  const opened = await call('write_goal', { ...initialGoal, cwd, text: 'Export data. '.repeat(50) })
  const preview = JSON.stringify(opened).slice(0, 400)
  assert.match(preview, /full instructions before choosing tasks or roles/)
  assert.doesNotMatch(preview, /Report outstanding risks/)
  assert.match(opened.warnings[0], /unknown field extra/)
  const status = await call('read_members')
  assert.equal(status.instructions, undefined)
  const recovered = await call('read_members', { includeInstructions: true })
  assert.deepEqual(recovered, { ...status, instructions: opened.instructions })
  assert.match(recovered.instructions, /no role matches or delegation is unavailable.*as Leader/)
  assert.match(recovered.instructions, /Ask before publishing/)
  assert.ok(recovered.instructions.endsWith(policy))
})

test(
  'Codex isolates simultaneous threads and rejects unbound tool calls',
  { timeout: 15000 },
  async (t) => {
    const { call, initialGoal } = await connect(t)
    const { entries } = await call('playbook_list', { cwd: initialGoal.cwd })
    assert.equal(entries[0].name, initialGoal.playbook)
    await assert.rejects(call('read_messages'), /Specify playbook/)
    await assert.rejects(call('write_goal', initialGoal, ''), /threadId/)
    const first = await call('write_goal', initialGoal)
    assert.equal(first.playbook, initialGoal.playbook)
    assert.equal((await call('read_members')).playbook, initialGoal.playbook)
    assert.match(first.instructions, /wait_updates/)
    await assert.rejects(call('read_members', {}, 'other'), /No Teamwork session/)
    const second = await call('write_goal', initialGoal, 'other')
    assert.notEqual(first.activation, second.activation)
    assert.equal('native' in first, false)
    assert.deepEqual(
      (await call('read_members')).members.map((m) => m.id),
      ['main'],
    )
    const [initial] = (await call('read_goals')).goals
    assert.equal(initial.text, initialGoal.text)
    const { goal: dates } = await call('write_goal', { action: 'upsert', text: 'Check dates' })
    assert.equal(dates.text, 'Check dates')
    assert.equal(new Date(dates.createdAt).toISOString(), dates.createdAt)
    assert.deepEqual(
      (await call('read_goals', {}, 'other')).goals.map((g) => g.text),
      [initialGoal.text],
    )
    assert.deepEqual((await call('wait_updates', { seconds: 0 })).status, 'idle')
    const assignment = await call('post_message', { receivers: ['developer'], content: 'Fix export' })
    assert.equal('native' in assignment, false)
    assert.equal((await drain(call)).members[1].lastResult, 'Verified')
    assert.equal((await call('read_messages', { receiver: 'main' })).messages.length, 1)
    assert.deepEqual((await call('read_messages', {}, 'other')).messages, [])
    assert.deepEqual(
      (await call('read_members', {}, 'other')).members.map((m) => m.id),
      ['main'],
    )
    for (const sender of ['developer', 'system:loop'])
      await assert.rejects(call('post_message', { sender, content: 'forged' }))
    assert.equal((await call('read_members')).activation, first.activation)
    assert.equal((await call('read_members', {}, 'other')).activation, second.activation)
    assert.deepEqual((await call('wait_updates', {}, 'other')).status, 'idle')
  },
)

for (const correction of ['use UTC', 'decline', 'uncertain', 'missing outcome'])
  test(
    'ACP steerTurn handles a same-task correction once: ' + correction,
    { timeout: 15000 },
    async (t) => {
      const { call, initialGoal } = await connect(t, 'root', true)
      await call('write_goal', initialGoal)
      const direct = (content) =>
        call('post_message', { task: 'csv', receivers: ['developer'], content })
      await direct('await correction')
      assert.match(
        (await call('wait_updates', { seconds: 5 })).notices.map((n) => n.text).join(' '),
        /ready for steer/,
      )
      const { message } = await direct(correction)
      const idle = await drain(call)
      assert.equal(idle.members[1].failure, undefined)
      const { messages } = await call('read_messages', { receiver: 'main' })
      assert.deepEqual(
        messages.map((m) => m.preview),
        [
          'ready for steer',
          ...(correction === 'decline' ? [] : ['received ' + message.id + ' ' + correction]),
        ],
      )
      await call.close()
      const events = readFileSync(
        join(initialGoal.cwd, '.teamwork/sessions/codex/root/events.jsonl'),
        'utf8',
      )
        .trim()
        .split('\n')
        .map(JSON.parse)
      assert.equal(events.filter((e) => e.type === 'member.delivered' && e.role !== 'main').length, 2)
      assert.equal(
        events.find((e) => e.type === 'member.steered')?.outcome,
        correction === 'use UTC' ? 'accepted' : 'unknown',
      )
    },
  )

test(
  'Bundled Codex MCP waits for a member question and two subscription-driven review rounds',
  { timeout: 30000 },
  async (t) => {
    const { call, initialGoal } = await connect(t, 'first', true)
    await call('write_goal', initialGoal)
    await call('post_message', { receivers: ['developer'], content: 'Add export' })
    const blocked = await call('wait_updates')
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
    await call.restart()
    await call('playbook_list', { cwd: initialGoal.cwd })
    assert.deepEqual((await call('read_messages', { query: 'reviews.' })).messages, reviews.messages)
    await assert.rejects(call('post_message', { replyTo: 'missing', content: 'stale' }), /Unknown/)
    await call.close()
  },
)

test(
  'A timed wait leaves the assignment running and shutdown releases a pending wait',
  { timeout: 20000 },
  async (t) => {
    const { call, initialGoal } = await connect(t, 'first', true)
    const first = await call('write_goal', initialGoal)
    await call('post_message', { receivers: ['developer'], content: 'wait for interruption' })
    await assert.rejects(call('wait_updates', { seconds: 46 }))
    await assert.rejects(call('wait_updates', { playbook: initialGoal.playbook }))
    const pending = await call('wait_updates', { seconds: 1 })
    assert.deepEqual(pending, { status: 'timeout' })
    assert.deepEqual(await call('wait_updates', { seconds: 1 }), pending)
    assert.equal((await call('read_members')).members[1].phase, 'running')
    assert.equal((await call('read_members')).activation, first.activation)
    const interrupted = assert.rejects(call('wait_updates'), /closed|not connected/i)
    await call.close()
    await interrupted
  },
)

test(
  'Cancelling a pending wait leaves a later notice for the next live wait',
  { timeout: 10000 },
  async (t) => {
    const { call, initialGoal } = await connect(t)
    await call('write_goal', initialGoal)
    await call('post_message', { receivers: ['developer'], content: 'hold' })
    const controller = new AbortController()
    const waiting = assert.rejects(call('wait_updates', {}, undefined, controller.signal), /abort/i)
    await assert.rejects(call('wait_updates', { seconds: 0 }), /already pending/)
    controller.abort()
    await waiting
    await call('read_members')
    await call('post_message', { receivers: ['reviewer'], content: 'review' })
    const notice = await call('wait_updates')
    assert.equal(notice.status, 'updated')
    assert.equal(notice.notices[0].playbook, initialGoal.playbook)
    assert.match(notice.notices.map((n) => n.text).join(' '), /Evidence/)
    assert.equal((await call('wait_updates', { seconds: 0 })).status, 'timeout')
    await call.close()
  },
)

test('Board tools page through matching progress and read full evidence beyond the preview', async (t) => {
  const { call, initialGoal } = await connect(t)
  await call('write_goal', initialGoal)
  const { message: first } = await call('post_message', {
    kind: 'progress',
    where: 'docs/api.md',
    content: 'Checkpoint one',
  })
  assert.equal(first.where, 'docs/api.md')
  assert.equal((await call('read_members')).members[0].progress.messageId, first.id)
  await assert.rejects(
    call('post_message', { where: 'docs/api.md', content: 'invalid' }),
    /Only progress/,
  )
  await call('post_message', { kind: 'progress', content: 'Unrelated update' })
  assert.equal((await call('read_members')).members[0].progress.where, undefined)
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
  assert.equal(recent.messages[0].sender, 'main')
  assert.ok(!('senderRole' in recent.messages[0]))
  assert.ok(!('role' in recent.messages[0]))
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
  await call.close()
})

test('invalid goal writes leave an unopened Board untouched', async (t) => {
  const { call, initialGoal, close } = await connect(t)
  const { cwd, playbook } = initialGoal
  await assert.rejects(call('write_goal', { cwd, playbook, action: 'upsert' }), /text/)
  await assert.rejects(call('write_goal', { cwd, playbook, action: 'complete' }), /id/)
  await assert.rejects(call('write_goal', { ...initialGoal, id: 'unknown' }), /UNKNOWN_GOAL/)
  await assert.rejects(call('write_goal', { ...initialGoal, id: '' }), /non-empty/)
  assert.deepEqual((await call('playbook_list', { cwd })).boards, [])
  await close()
})

test('Leader frees a goal slot explicitly before adding another', async (t) => {
  const { call, initialGoal } = await connect(t)
  writeFileSync(join(initialGoal.cwd, '.agents/playbooks/patch-review/config.json'), '{"maxGoals":1}')
  await call('write_goal', initialGoal)
  assert.equal((await call('read_members')).maxGoals, 1)
  const [goal] = (await call('read_goals')).goals
  await assert.rejects(
    call('write_goal', { action: 'upsert', text: 'extra' }),
    /GOAL_QUOTA_EXCEEDED.*maxGoals=1/,
  )
  assert.deepEqual((await call('read_goals')).goals, [goal])
  const write = { ...initialGoal, id: goal.id, text: 'Revised export' }
  const { goal: revised } = await call('write_goal', write)
  assert.equal(revised.id, goal.id)
  assert.equal(revised.createdAt, goal.createdAt)
  assert.ok(revised.updatedAt > goal.updatedAt)
  assert.deepEqual((await call('read_goals')).goals, [revised])
  await call('write_goal', { action: 'complete', playbook: goal.playbook, id: goal.id })
  await assert.rejects(call('write_goal', write), /UNKNOWN_GOAL/)
  const { goal: next } = await call('write_goal', { action: 'upsert', text: 'next' })
  await assert.rejects(
    call('write_goal', { action: 'complete', playbook: goal.playbook, id: goal.id }),
    /UNKNOWN_GOAL/,
  )
  assert.deepEqual((await call('read_goals')).goals, [next])
  await call.close()
})

test('Zero slots keep role work, evidence and notifications in the Leader thread', async (t) => {
  const { call, initialGoal } = await connect(t)
  const dir = join(initialGoal.cwd, '.agents/playbooks/patch-review')
  writeFileSync(join(dir, 'config.json'), '{"maxMembers":0}')
  writeFileSync(join(dir, 'roles/developer/config.json'), '{"harness":"not-installed"}')
  const playbook = await call('write_goal', initialGoal)
  assert.match(playbook.instructions, /Playbook maxMembers=0/)
  assert.match(playbook.instructions, /cannot satisfy an independent check/)
  await assert.rejects(
    call('post_message', { receivers: ['developer@api'], content: 'Fix' }),
    /maxMembers=0/,
  )
  const { message: post } = await call('post_message', { topic: 'changes.ready', content: 'candidate' })
  assert.equal(post.sender, 'main')
  const status = await call('wait_updates', { seconds: 0 })
  assert.match(status.notices.map((n) => n.text).join(' '), /reviewer/)
  const details = await call('read_members')
  assert.equal(details.maxMembers, 0)
  assert.ok(!('remaining' in details) && !('paused' in details))
  assert.deepEqual(
    details.members.map((m) => [m.id, m.role]),
    [['main', 'leader']],
  )
  const restored = await call('read_members', { includeInstructions: true })
  assert.equal(restored.instructions, playbook.instructions)
  assert.deepEqual((await call('read_messages', { ids: [post.id] })).messages[0], post)
  await call.close()
})

test('a full Playbook forwards an unmatched subscription without changing roles', async (t) => {
  const { call, initialGoal } = await connect(t)
  writeFileSync(join(initialGoal.cwd, '.agents/playbooks/patch-review/config.json'), '{"maxMembers":1}')
  await call('write_goal', initialGoal)
  await call('post_message', { receivers: ['developer@api'], content: 'publish patch' })
  const status = await call('wait_updates')
  assert.match(
    status.notices.map((n) => n.text).join(' '),
    /MEMBER_QUOTA_EXCEEDED.*Playbook maxMembers=1/,
  )
  await assert.rejects(
    call('post_message', { receivers: ['developer@ui'], content: 'Fix UI' }),
    /MEMBER_QUOTA_EXCEEDED.*Playbook maxMembers=1.*developer@api.*read_members/,
  )
  const restored = await call('read_members')
  assert.deepEqual(
    restored.members.map((m) => m.id),
    ['main', 'developer@api'],
  )
  assert.match(status.notices.map((n) => n.text).join(' '), /reviewer/)
  await call.close()
})

test('Playbook owns the role limit and checks member addresses', async (t) => {
  const { call, initialGoal } = await connect(t)
  const settings = join(initialGoal.cwd, '.teamwork/config.json')
  mkdirSync(join(initialGoal.cwd, '.teamwork'), { recursive: true })
  writeFileSync(
    join(initialGoal.cwd, '.agents/playbooks/patch-review/roles/developer/config.json'),
    '{"maxMembers":1}',
  )
  const override = (value) =>
    writeFileSync(settings, JSON.stringify({ roles: { 'patch-review/developer': value } }))
  override({ maxMembers: 2 })
  await assert.rejects(call('write_goal', initialGoal), /maxMembers/)
  override({ models: ['fast'] })
  await call('write_goal', initialGoal)
  await assert.rejects(call('post_message', { receivers: ['developer@'], content: 'bad' }), /Unknown/)
  await call('post_message', { receivers: ['developer@api'], content: 'Build' })
  assert.deepEqual((await drain(call)).members[1].config.models, ['fast'])
  await assert.rejects(
    call('post_message', { receivers: ['developer@ui'], content: 'Fix' }),
    /maxMembers=1/,
  )
  await call('post_message', { receivers: ['developer@api'], content: 'Continue' })
  assert.equal((await call('read_members')).members.length, 2)
  await call.close()
})
test(
  'mixed App Server and ACP harnesses, model override and rejected harness leave the thread usable',
  { timeout: 30000 },
  async (t) => {
    const { call, initialGoal } = await connect(t)
    const playbook = join(initialGoal.cwd, '.agents/playbooks/patch-review')
    const config = join(playbook, 'roles/developer/config.json')
    writeFileSync(config, JSON.stringify({ harness: 'external', models: ['standard'] }))
    await assert.rejects(call('write_goal', initialGoal), /references unknown harness external/)
    mkdirSync(join(initialGoal.cwd, '.teamwork'), { recursive: true })
    const hostConfig = join(initialGoal.cwd, '.teamwork/config.json')
    writeFileSync(hostConfig, '{"profiles":{}}')
    await assert.rejects(call('write_goal', initialGoal), /Invalid Teamwork configuration/)
    writeFileSync(
      hostConfig,
      JSON.stringify({
        harnesses: [
          { name: 'codex', type: 'codex', command: ['unused-on-codex'] },
          {
            name: 'external',
            type: 'external',
            env: { TEAMWORK_TEST_HARNESS: 'external' },
            command: [
              process.execPath,
              fileURLToPath(new URL('../../acp/test/member.mjs', import.meta.url)),
              '--expect-quick',
            ],
          },
        ],

        roles: {
          'patch-review/developer': { models: ['missing', 'quick', 'standard'] },
          'patch-review/reviewer': { harness: 'native' },
        },
      }),
    )
    await call('write_goal', initialGoal)
    await call('write_goal', { action: 'upsert', text: 'Export API' })
    const job = await call('post_message', { receivers: ['developer@api'], content: 'Add export' })
    assert.equal(job.message.receivers[0], 'developer@api')
    const blocked = await call('wait_updates')
    const [q] = (await call('read_messages', { receiver: 'main' })).messages
    const questionId = q.id
    assert.equal(q.sender, job.message.receivers[0], JSON.stringify(blocked))
    await call('post_message', { replyTo: questionId, content: 'CSV' })
    const settled = await drain(call)
    assert.equal(settled.members.find((m) => m.role === 'reviewer').lastResult, 'Verified')
    const posts = await call('read_messages', { query: 'patch 1' })
    assert.equal(posts.messages[0].sender, job.message.receivers[0])
    await call.close()
    const events = readFileSync(
      join(initialGoal.cwd, '.teamwork/sessions/codex/first/events.jsonl'),
      'utf8',
    )
      .trim()
      .split('\n')
      .map(JSON.parse)
    assert.equal(events.find((e) => e.type === 'member.bound' && e.backend === 'acp').model, 'quick')
  },
)

test(
  'After a failed ACP turn only a new message reconnects to the original session',
  { timeout: 20000 },
  async (t) => {
    const { call, initialGoal } = await connect(t, 'leader', true)
    await call('write_goal', initialGoal)
    const delegate = (task) => call('post_message', { receivers: ['developer@api'], content: task })
    await delegate('fail this turn')
    const failed = await call('wait_updates')
    assert.match(failed.notices.map((n) => n.text).join(' '), /developer@api failed.*Check side effects/)
    assert.deepEqual((await call('read_messages', { receiver: 'main' })).messages, [])
    const before = (await call('read_members')).members
    await delegate('new assignment')
    const next = await call('wait_updates')
    assert.equal(
      (await call('read_messages', { receiver: 'main' })).messages[0].sender,
      'developer@api',
      JSON.stringify(next),
    )
    const after = (await call('read_members')).members
    assert.equal(after.length, 2)
    assert.equal(after[1].joinedAt, before[1].joinedAt)
    assert.ok(after[1].lastDeliveryAt > before[1].lastDeliveryAt)
    await call.close()
  },
)

test('an unavailable ACP model fails the assignment before a prompt', { timeout: 20000 }, async (t) => {
  const { call, initialGoal } = await connect(t, 'leader', true)
  writeFileSync(
    join(initialGoal.cwd, '.agents/playbooks/patch-review/roles/developer/config.json'),
    '{"models":["unavailable","absent"]}',
  )
  await call('write_goal', initialGoal)
  await call('post_message', { receivers: ['developer'], content: 'Do not run with another model' })
  const result = await call('wait_updates')
  assert.match(result.notices.map((n) => n.text).join(' '), /could not select ACP model unavailable/)
  assert.match((await call('read_members')).members[1].failure, /could not select ACP model unavailable/)
  assert.deepEqual((await call('read_messages', { receiver: 'main' })).messages, [])
  await call.close()
})

function hooks(home, session_id) {
  const plugin = resolve('dist/codex/plugins/teamwork')
  const manifest = JSON.parse(readFileSync(join(plugin, '.codex-plugin/plugin.json'), 'utf8'))
  const { hooks } = JSON.parse(readFileSync(join(plugin, manifest.hooks), 'utf8'))
  return (event = {}) => {
    const hook_event_name = 'UserPromptSubmit'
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
  const { call, initialGoal } = await connect(t, 'conversation')
  const hook = hooks(initialGoal.cwd, 'conversation')
  const text = '下一步？\n' + '检查📦'.repeat(12000) + ' 结束'
  hook({ prompt: 'BEFORE' })
  await call('write_goal', initialGoal)
  hook({ agent_id: 'worker', prompt: 'OTHER' })
  hook({ prompt: 'go on', transcript_path: '/PRIVATE/path', tool_input: { message: 'PRIVATE' } })
  hook({ prompt: text })
  hook({ prompt: 'Bearer abc123 tw-abcABC.' + 'b'.repeat(36) })
  hook({ prompt: 'api_key=PRIVATE password="PRIVATE value"' })
  assert.deepEqual((await call('read_messages')).messages, [])
  await call.close()
  hook({ prompt: 'AFTER' })
  const raw = readFileSync(
    join(initialGoal.cwd, '.teamwork/sessions/codex/conversation/events.jsonl'),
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
  assert.equal(run.deliveries.length, 0)
  assert.equal(run.posts, 0)
})

test('the Board survives a Codex process restart with observation off', async (t) => {
  const { call, initialGoal, close } = await connect(t, 'root', false, 'off')
  const first = await call('write_goal', initialGoal)
  const { message: post } = await call('post_message', { kind: 'progress', content: 'Checked headers' })
  await call('post_message', { receivers: ['developer@api'], content: 'Fix export' })
  hooks(initialGoal.cwd, 'root')()
  const other = await connect(t, 'root', false, 'off', initialGoal.cwd)
  await assert.rejects(other.call('write_goal', { ...initialGoal, text: 'Rejected' }), /already active/)
  assert.deepEqual((await other.call('read_messages', { ids: [post.id] })).messages, [post])
  await close()
  await assert.rejects(other.call('write_goal', { ...initialGoal, id: 'missing' }), /UNKNOWN_GOAL/)
  const reopened = await other.call('write_goal', {
    ...initialGoal,
    id: first.goal.id,
    text: 'Check dates',
  })
  assert.equal(reopened.goal.id, first.goal.id)
  assert.equal(reopened.goal.createdAt, first.goal.createdAt)
  assert.notEqual(reopened.activation, first.activation)
  assert.deepEqual(
    (await other.call('read_goals')).goals.map((g) => g.text),
    ['Check dates'],
  )
  assert.deepEqual(
    (await other.call('read_messages', { kind: 'progress' })).messages.map((m) => m.id),
    [post.id],
  )
  assert.deepEqual((await other.call('read_messages', { ids: [post.id] })).messages[0], post)
  await other.close()
  assert.ok(!existsSync(join(initialGoal.cwd, '.teamwork/sessions/codex/root/events.jsonl')))
})

for (const unavailable of [false, true])
  test(
    'ACP restores a member across processes, missing session: ' + unavailable,
    { timeout: 20000 },
    async (t) => {
      const first = await connect(t, 'root', true, 'off')
      const { initialGoal } = first
      const job = { receivers: ['developer@api'], content: 'Inspect' }
      await first.call('write_goal', initialGoal)
      await first.call('post_message', job)
      const status = await first.call('wait_updates')
      assert.equal(
        (await first.call('read_messages', { receiver: 'main' })).messages[0].sender,
        'developer@api',
        JSON.stringify(status),
      )
      await first.close()
      const { call } = await connect(t, 'root', false, 'off', initialGoal.cwd)
      if (unavailable) writeFileSync(join(initialGoal.cwd, '.missing-acp-session'), '')
      await call('write_goal', initialGoal)
      await call('post_message', { ...job, content: 'Verify resume' })
      const settled = await drain(call)
      assert.equal(
        (await call('read_messages', { receiver: 'main' })).messages.at(-1).preview,
        unavailable ? 'fresh' : 'restored',
        JSON.stringify(settled),
      )
      await call.close()
    },
  )

test('Codex 0.4 connects a message-only ACP seat', { timeout: 20000 }, async (t) => {
  const { call, initialGoal } = await connect(t, 'leader', true)
  const config = join(initialGoal.cwd, '.teamwork/config.json')
  const host = JSON.parse(readFileSync(config, 'utf8'))
  host.harnesses[0].command[1] = fileURLToPath(
    new URL('../../acp/test/acp-fixture.mjs', import.meta.url),
  )
  writeFileSync(config, JSON.stringify(host))
  await call('write_goal', initialGoal)
  await call('post_message', { receivers: ['developer'], kind: 'question', content: 'inspect' })
  const result = await call('wait_updates')
  const { messages } = await call('read_messages', { receiver: 'main', kind: 'answer' })
  assert.equal(messages[0]?.preview, 'checked', JSON.stringify(result))
  await call.close()
})

test('one Codex Leader directs two teams with identical roles and watches across restart', async (t) => {
  const { call, initialGoal } = await connect(t)
  const { cwd, playbook } = initialGoal
  const other = 'second-review'
  const path = join(cwd, '.agents/playbooks', other)
  cpSync('examples/patch-review', path, { recursive: true })
  const file = join(path, 'PLAYBOOK.md')
  writeFileSync(file, readFileSync(file, 'utf8').replace('name: patch-review', 'name: ' + other))
  const directory = await call('read_members', { cwd })
  assert.deepEqual(
    directory.roles
      .filter((r) => r.id === 'developer')
      .map((r) => r.identity)
      .sort(),
    [playbook + '/developer', other + '/developer'],
  )
  assert.deepEqual(directory.members, [])
  await assert.rejects(
    call('post_message', {
      receivers: [playbook + '/developer', other + '/developer'],
      content: 'mixed',
    }),
    /one Board/,
  )
  await assert.rejects(
    call('post_message', { receivers: [other + '/missing'], content: 'unknown' }),
    /UNKNOWN_MEMBER/,
  )
  await assert.rejects(
    call('post_message', { playbook, kind: 'answer', content: 'no reference' }),
    /replyTo/,
  )
  assert.deepEqual((await call('playbook_list', { cwd })).boards, [])
  const first = await call('post_message', {
    receivers: [playbook + '/developer/api'],
    content: 'Inspect A',
  })
  assert.equal(first.message.receivers[0], 'developer@api')
  assert.deepEqual((await call('read_goals')).goals, [])
  const [left, right] = await Promise.all([
    call('write_goal', initialGoal),
    call('write_goal', { ...initialGoal, playbook: other }),
  ])
  await assert.rejects(call('write_goal', { ...initialGoal, id: right.goal.id }), /UNKNOWN_GOAL/)
  const goals = (await call('read_goals')).goals
  assert.deepEqual(goals.map((g) => g.playbook).sort(), [playbook, other])
  assert.deepEqual(Object.keys(right.goal).sort(), ['createdAt', 'id', 'playbook', 'text', 'updatedAt'])
  await assert.rejects(call('write_goal', { action: 'complete', id: left.goal.id }), /playbook/)
  await assert.rejects(
    call('post_message', { topic: 'changes.ready', content: 'ambiguous' }),
    /Specify playbook/,
  )
  await assert.rejects(call('read_messages'), /Specify playbook/)
  const second = await call('post_message', {
    playbook: other,
    topic: 'changes.ready',
    content: 'Inspect B',
  })

  const notices = []
  const roster = await drain(call, notices)
  assert.deepEqual([...new Set(notices.map((n) => n.playbook))].sort(), [playbook, other])
  assert.deepEqual(roster.members.map((m) => m.identity).sort(), [
    playbook + '/developer/api',
    playbook + '/leader/main',
    other + '/leader/main',
    other + '/reviewer/reviewer',
  ])
  for (const [name, post, sender] of [
    [playbook, first, 'developer@api'],
    [other, second, 'reviewer'],
  ]) {
    const messages = await call('read_messages', { playbook: name })
    assert.deepEqual(
      messages.messages.map((m) => m.sender),
      ['main', sender],
    )
    assert.equal(messages.messages[0].id, post.message.id)
  }
  const rpc = () => readFileSync(join(cwd, 'rpc.log'), 'utf8').trim().split('\n').map(JSON.parse)
  const directories = rpc()
    .filter((r) => r.id === 'directory')
    .map((r) => JSON.parse(r.result.contentItems[0].text))
  assert.equal(directories.length, 2)
  for (const d of directories) {
    assert.equal(d.roles.length, 3)
    assert.equal(d.members.length, 2)
    assert.equal(new Set(d.members.map((m) => m.identity.split('/')[0])).size, 1)
  }
  const requests = rpc().filter((r) => r.method === 'turn/start')
  assert.equal(new Set(requests.map((r) => r.params.threadId)).size, 2)
  await call('write_goal', { action: 'complete', playbook: right.goal.playbook, id: right.goal.id })
  await call.restart()
  assert.deepEqual((await call('read_goals', { cwd })).goals, [left.goal])
  await call('post_message', { receivers: [playbook + '/developer/api'], content: 'Follow up' })
  await drain(call)
  assert.equal(
    rpc().findLast((r) => r.method === 'thread/resume').params.threadId,
    requests.find((r) => r.params.input[0].text.includes('Inspect A')).params.threadId,
  )
})

async function appFixture(t, models = ['new', 'example', 'fast']) {
  const fixture = await connect(t, 'app-main')
  const { cwd } = fixture.initialGoal
  writeFileSync(
    join(cwd, '.agents/playbooks/patch-review/roles/developer/config.json'),
    JSON.stringify({ harness: 'codex', models }),
  )
  const log = () => readFileSync(join(cwd, 'rpc.log'), 'utf8').trim().split('\n').map(JSON.parse)
  const { call, initialGoal } = fixture
  await call('write_goal', initialGoal)
  const assign = (content) =>
    call('post_message', { receivers: ['developer@api'], task: 'verify', content })
  async function received() {
    for (let i = 0; i < 100; i++) {
      if ((await call('read_members')).members[1]?.activity?.kind === 'tool') return
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.fail('Member did not receive work')
  }
  return { call, initialGoal, log, assign, received }
}

test('Codex does not start a thread when every candidate is missing', async (t) => {
  const { call, log, assign } = await appFixture(t, ['absent', 'missing'])
  await assign('verify')
  assert.match((await drain(call)).members[1].failure, /No available model among absent, missing/)
  assert.ok(!log().some((frame) => ['thread/start', 'turn/start'].includes(frame.method)))
})

test('wait_updates only reports the latest idle transition for the current goals', async (t) => {
  const { call, assign, received } = await appFixture(t)
  const check = () => call('wait_updates', { seconds: 0 })
  const [goal] = (await call('read_goals')).goals
  const finish = async () => {
    await assign('hold')
    await received()
    await assign('steer')
    for (let i = 0; i < 100; i++) {
      if ((await call('read_members')).members[1].phase === 'idle') return
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.fail('Member did not become idle')
  }
  await finish()
  await assign('hold')
  await received()
  assert.deepEqual(await check(), { status: 'timeout' })
  await assign('steer')
  await drain(call)
  await finish()
  await finish()
  const current = await check()
  assert.equal(current.status, 'updated')
  assert.deepEqual(
    current.notices.map((n) => JSON.parse(n.text).sender),
    ['system:idle'],
  )
  await finish()
  await call('write_goal', { playbook: goal.playbook, action: 'upsert', id: goal.id, text: 'New scope' })
  assert.deepEqual(await check(), { status: 'idle' })
  await finish()
  await call('write_goal', { playbook: goal.playbook, action: 'complete', id: goal.id })
  assert.deepEqual(await check(), { status: 'idle' })
})

test('each Codex Client prefers its own successful model after reconnect', async (t) => {
  const { call, log, assign, initialGoal } = await appFixture(t)
  await assign('verify')
  await drain(call)
  await assign('fail')
  await drain(call)
  assert.equal(log().filter((r) => r.method === 'turn/start').length, 2)
  writeFileSync(join(initialGoal.cwd, 'new-model'), '')
  await assign('retry')
  await drain(call)
  await call('post_message', { receivers: ['developer@ui'], content: 'verify' })
  await drain(call)
  const opened = log().filter((r) => ['thread/start', 'thread/resume'].includes(r.method))
  assert.deepEqual(
    opened.map((r) => r.params.model),
    ['example', 'example', 'new'],
  )
  await call.close()
  const events = readFileSync(
    join(initialGoal.cwd, '.teamwork/sessions/codex/app-main/events.jsonl'),
    'utf8',
  )
    .trim()
    .split('\n')
    .map(JSON.parse)
  assert.deepEqual(
    events.filter((e) => e.type === 'member.bound').map((e) => e.model),
    ['example', 'example', 'new'],
  )
})

test(
  'App Server binds member tools, denies approvals and resumes only the saved thread',
  { timeout: 15000 },
  async (t) => {
    const { call, initialGoal, log, assign } = await appFixture(t)
    await assign('verify')
    const state = await drain(call)
    assert.equal(state.members[1].lastResult, 'Verified')
    const first = log()
    const start = first.find((r) => r.method === 'thread/start')
    assert.ok(!first.some((r) => r.method === 'config/read'))
    assert.equal(start.params.model, 'example')
    assert.deepEqual(start.params.dynamicTools.map((t) => t.name).sort(), [
      'post_message',
      'read_goals',
      'read_members',
      'read_messages',
    ])
    assert.equal(first.find((r) => r.id === 'approval').result.decision, 'decline')
    assert.deepEqual(first.find((r) => r.id === 'file').result, { decision: 'decline' })
    assert.deepEqual(first.find((r) => r.id === 'permissions').result, {
      permissions: {},
      scope: 'turn',
    })
    assert.deepEqual(first.find((r) => r.id === 'elicitation').result, {
      action: 'decline',
      content: null,
    })
    for (const id of [
      'late',
      'forbidden',
      'foreign',
      'otherMembers',
      'otherMessages',
      'otherPost',
      'mixed',
      'after',
    ])
      assert.equal(first.find((r) => r.id === id).result.success, false)
    for (const id of ['foreign', 'otherMembers', 'otherMessages', 'otherPost', 'mixed'])
      assert.match(
        first.find((r) => r.id === id).result.contentItems[0].text,
        /bound to patch-review.*Omit playbook.*Leader.*other/,
      )
    const result = (id) => JSON.parse(first.find((r) => r.id === id).result.contentItems[0].text)
    assert.equal(result('post').message.sender, 'developer@api')
    assert.deepEqual(
      result('goals').goals.map((g) => g.playbook),
      ['patch-review'],
    )
    assert.equal(result('directory').roles.length, 3)
    const original = first.find((r) => r.method === 'turn/start').params.threadId
    for (const missing of [false, true]) {
      await call.restart()
      if (missing) writeFileSync(join(initialGoal.cwd, 'missing'), '')
      await call('playbook_list', { cwd: initialGoal.cwd })
      await assign('another check')
      assert.equal((await drain(call)).members[1].lastResult, 'Verified')
      assert.equal(log().findLast((r) => r.method === 'thread/resume').params.threadId, original)
      assert.equal(
        log().findLast((r) => r.method === 'turn/start').params.threadId === original,
        !missing,
      )
    }
    const starts = log().filter((r) => r.method === 'thread/start')
    assert.equal(starts.length, 2)
    for (const { params } of starts) {
      assert.ok(!('approvalPolicy' in params))
      assert.ok(!('approvalsReviewer' in params))
    }
    assert.equal((await call('read_messages', { receiver: 'main' })).messages.length, 3)
  },
)
test('Codex resolves missing approval settings without giving the temporary thread work', async (t) => {
  const {
    call,
    initialGoal: { cwd },
    log,
    assign,
  } = await appFixture(t)
  await assign('verify')
  await drain(call)
  const original = log().find((r) => r.method === 'turn/start').params.threadId
  for (const [config, defaults] of [
    [
      { approval_policy: null, approvals_reviewer: null },
      { approvalPolicy: 'untrusted', approvalsReviewer: 'user' },
    ],
    [
      { approval_policy: 'on-request' },
      { approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' },
    ],
  ]) {
    await call.restart()
    const offset = log().length
    writeFileSync(join(cwd, 'approvals.json'), JSON.stringify({ config, defaults }))
    await call('playbook_list', { cwd })
    await assign('resume')
    assert.equal((await drain(call)).members[1].lastResult, 'Verified')
    const frames = log().slice(offset)
    const lifecycle = frames.filter((r) => r.method?.startsWith('thread/') || r.method === 'config/read')
    assert.deepEqual(
      lifecycle.map((r) => r.method),
      ['config/read', 'thread/start', 'thread/unsubscribe', 'thread/resume'],
    )
    const [read, probe, release, resume] = lifecycle
    assert.equal(read.params.cwd, resume.params.cwd)
    assert.deepEqual(probe.params, { ephemeral: true, model: 'example' })
    assert.notEqual(release.params.threadId, original)
    assert.equal(resume.params.approvalPolicy, defaults.approvalPolicy)
    assert.equal(resume.params.approvalsReviewer, defaults.approvalsReviewer)
    assert.deepEqual(
      frames.filter((r) => r.method === 'turn/start').map((r) => r.params.threadId),
      [original],
    )
  }
})

test('Codex fails closed on approval lookup errors and unsupported sandboxes', async (t) => {
  const {
    call,
    initialGoal: { cwd },
    log,
    assign,
  } = await appFixture(t)
  await assign('verify')
  await drain(call)
  for (const [settings, failure] of [
    [{ error: 'private-setting' }, /config\/read.*-32600/],
    [{ config: { approval_policy: 'never', approvals_reviewer: 'private-setting' } }, /config\/read/],
    [
      { config: { approval_policy: 'never', approvals_reviewer: 'user' }, sandbox: 'dangerFullAccess' },
      /sandbox/,
    ],
  ]) {
    await call.restart()
    writeFileSync(join(cwd, 'approvals.json'), JSON.stringify(settings))
    await call('playbook_list', { cwd })
    await assign('resume')
    const state = await drain(call)
    assert.match(state.members[1].failure, failure)
    assert.doesNotMatch(JSON.stringify(state), /private-setting/)
  }
  await call.close()
  assert.doesNotMatch(JSON.stringify(log()), /private-setting/)
  assert.equal(log().filter((r) => r.method === 'thread/start').length, 1)
  assert.equal(log().filter((r) => r.method === 'thread/resume').length, 1)
  assert.equal(log().filter((r) => r.method === 'turn/start').length, 1)
  assert.doesNotMatch(
    readFileSync(join(cwd, '.teamwork/sessions/codex/app-main/events.jsonl'), 'utf8'),
    /private-setting/,
  )
})

for (const correction of ['steer', 'decline'])
  test('App Server applies a correction once: ' + correction, { timeout: 10000 }, async (t) => {
    const { call, log, assign, received } = await appFixture(t)
    await assign('hold')
    await received()
    await assign(correction)
    await drain(call)
    assert.equal(log().filter((r) => r.method === 'turn/steer').length, 1)
    assert.equal(log().filter((r) => r.method === 'turn/start').length, correction === 'steer' ? 1 : 2)
  })
test('App Server interrupts the live turn on shutdown', { timeout: 10000 }, async (t) => {
  const { call, log, assign, received } = await appFixture(t)
  await assign('hold')
  await received()
  await call.close()
  assert.equal(log().filter((r) => r.method === 'turn/interrupt').length, 1)
})
test(
  'App Server retries only new work after a failed turn and blocks uncertain delivery',
  { timeout: 10000 },
  async (t) => {
    const { call, log, assign } = await appFixture(t)
    await assign('fail')
    assert.match((await drain(call)).members[1].failure, /failed/)
    await assign('disconnect')
    assert.equal((await drain(call)).members[1].phase, 'faulted')
    await assign('no automatic replay')
    assert.equal(log().filter((r) => r.method === 'turn/start').length, 2)
  },
)

test('a member cannot start a turn with Leader tools in its effective MCP inventory', async (t) => {
  const { call, assign, initialGoal, log } = await appFixture(t)
  writeFileSync(join(initialGoal.cwd, 'leak'), '')
  await assign('do not submit')
  const state = await drain(call)
  assert.match(state.members[1].failure, /Leader tools/)
  assert.equal(
    log().some((r) => r.method === 'turn/start'),
    false,
  )
})

test('the Leader posts once and watched handoffs finish without native actions', async (t) => {
  const { call, initialGoal, listTools } = await connect(t)
  assert.deepEqual((await listTools()).tools.map((tool) => tool.name).sort(), [
    'playbook_list',
    'post_message',
    'read_goals',
    'read_members',
    'read_messages',
    'remove_member',
    'wait_updates',
    'write_goal',
  ])
  await call('write_goal', initialGoal)
  await call('post_message', { receivers: ['developer@api'], content: 'publish patch' })
  const state = await drain(call)
  assert.deepEqual(
    state.members.map((m) => m.id),
    ['main', 'developer@api', 'reviewer'],
  )
  assert.ok(state.members.slice(1).every((m) => m.lastResult === 'Verified' && m.phase === 'idle'))
  const { messages } = await call('read_messages')
  assert.deepEqual(
    messages.map((m) => m.sender),
    ['main', 'developer@api', 'reviewer'],
  )
  assert.equal(messages[1].topic, 'changes.ready')
  const requests = readFileSync(join(initialGoal.cwd, 'rpc.log'), 'utf8')
    .trim()
    .split('\n')
    .map(JSON.parse)
  assert.equal(requests.filter((r) => r.method === 'thread/start').length, 2)
})

test('named members in one role run concurrently and retain separate threads', async (t) => {
  const { call, initialGoal } = await connect(t)
  await call('write_goal', initialGoal)
  const receivers = ['developer@api', 'developer@ui']
  await call('post_message', { receivers, content: 'hold', task: 'parallel' })
  for (let i = 0; i < 100; i++) {
    const active = (await call('read_members')).members.filter((m) => m.phase === 'running')
    if (active.length === 2) break
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  const before = (await call('read_members')).members.filter((m) => m.phase === 'running')
  assert.equal(before.length, 2)
  assert.ok(before.every((m) => m.busySince && m.pending === 0))
  await call('post_message', { receivers, task: 'parallel', content: 'steer' })
  await drain(call)
  await call('post_message', { receivers, content: 'check' })
  await drain(call)
  const frames = readFileSync(join(initialGoal.cwd, 'rpc.log'), 'utf8')
    .trim()
    .split('\n')
    .map(JSON.parse)
  assert.equal(frames.filter((r) => r.method === 'thread/start').length, 2)
  const turns = frames.filter((r) => r.method === 'turn/start').map((r) => r.params.threadId)
  assert.equal(new Set(turns).size, 2)
  assert.ok(turns.every((id) => turns.filter((t) => t === id).length === 2))
  assert.deepEqual(
    (await call('read_messages', { receiver: 'main' })).messages.map((m) => m.sender).sort(),
    receivers,
  )
})

test(
  'two named Codex homes run side by side and a changed home cannot resume its old thread',
  { timeout: 20000 },
  async (t) => {
    const { call, initialGoal } = await connect(t)
    const { cwd } = initialGoal
    const directory = join(cwd, '.teamwork')
    mkdirSync(directory, { recursive: true })
    const configure = (second) => {
      const harnesses = ['codex', 'second'].map((name, i) => ({
        name,
        type: 'codex',
        command: ['unused-on-codex'],
        env: { CODEX_HOME: join(cwd, i ? second : 'one'), TEAMWORK_TEST_MARKER: 'private-marker' },
      }))
      for (const h of harnesses) mkdirSync(h.env.CODEX_HOME, { recursive: true })
      writeFileSync(
        join(directory, 'config.json'),
        JSON.stringify({
          harnesses,
          roles: {
            'patch-review/developer': { harness: 'codex', models: ['fast'] },
            'patch-review/reviewer': { harness: 'second', models: ['fast'] },
          },
        }),
      )
    }
    async function exercise() {
      await call('write_goal', initialGoal)
      await call('post_message', { receivers: ['developer', 'reviewer'], content: 'test homes' })
      const result = await drain(call)
      const members = result.members.slice(1)
      assert.deepEqual(
        members.map((m) => [m.harness, m.harnessType, m.backend, m.model, m.lastResult]),
        [
          ['codex', 'codex', 'codex-app-server', 'fast', 'Verified'],
          ['second', 'codex', 'codex-app-server', 'fast', 'Verified'],
        ],
      )
      assert.doesNotMatch(JSON.stringify(result), /CODEX_HOME|private-marker|fingerprint/)
    }
    configure('two')
    await exercise()
    await call.restart()
    const policy = {
      granular: {
        sandbox_approval: true,
        rules: false,
        skill_approval: true,
        request_permissions: false,
        mcp_elicitations: true,
      },
    }
    writeFileSync(
      join(cwd, 'one/approvals.json'),
      JSON.stringify({
        config: {
          approval_policy: policy,
          approvals_reviewer: 'auto_review',
          instructions: 'private-setting',
        },
      }),
    )
    configure('three')
    await exercise()
    await call.close()
    const threads = (home) =>
      readFileSync(join(cwd, home, 'threads.log'), 'utf8')
        .trim()
        .split('\n')
    assert.deepEqual(threads('one'), ['thread/start', 'thread/resume'])
    assert.deepEqual(threads('two'), ['thread/start'])
    assert.deepEqual(threads('three'), ['thread/start'])
    const rpc = readFileSync(join(cwd, 'rpc.log'), 'utf8')
    assert.doesNotMatch(rpc, /private-setting/)
    const resume = rpc
      .trim()
      .split('\n')
      .map(JSON.parse)
      .find((r) => r.method === 'thread/resume')
    assert.deepEqual(resume.params.approvalPolicy, policy)
    assert.equal(resume.params.approvalsReviewer, 'auto_review')
    const history = readFileSync(join(directory, 'sessions/codex/first/events.jsonl'), 'utf8')
    assert.doesNotMatch(history, /private-marker|CODEX_HOME|fingerprint|private-setting/)
    assert.deepEqual(
      new Set(
        history
          .trim()
          .split('\n')
          .map(JSON.parse)
          .filter((e) => e.type === 'member.bound')
          .map((e) => e.harness),
      ),
      new Set(['codex', 'second']),
    )
  },
)

test(
  'Codex uses the installed DSH ACP profile with only a role harness name',
  { timeout: 15000 },
  async (t) => {
    const { call, initialGoal } = await connect(t)
    const { cwd } = initialGoal
    const dsh = join(cwd, 'bin', 'dsh')
    const fixture = new URL('../../acp/test/acp-fixture.mjs', import.meta.url)
    writeFileSync(
      dsh,
      [
        '#!/usr/bin/env node',
        "if(process.argv.slice(2).join(' ')!=='--profile acp')process.exit(1)",
        'process.argv.length=2',
        'import(' + JSON.stringify(fixture.href) + ')',
      ].join('\n'),
      { mode: 0o755 },
    )
    writeFileSync(
      join(cwd, '.agents/playbooks/patch-review/roles/developer/config.json'),
      JSON.stringify({ harness: 'dsh' }),
    )
    await call('write_goal', initialGoal)
    await call('post_message', { receivers: ['developer'], kind: 'question', content: 'inspect' })
    const state = await drain(call)
    const member = state.members.find((m) => m.id === 'developer')
    assert.equal(member.harness, 'dsh', JSON.stringify(state))
    assert.equal(member.harnessType, 'dsh')
    assert.equal(member.backend, 'acp')
    assert.equal(
      (await call('read_messages', { receiver: 'main', kind: 'answer' })).messages[0]?.preview,
      'checked',
    )
    assert.ok(!existsSync(join(cwd, '.teamwork/config.json')))
  },
)

test('Leader removes an exact local member from the selected Board', async (t) => {
  const { call, initialGoal } = await connect(t)
  const { playbook } = initialGoal
  await call('write_goal', initialGoal)
  await assert.rejects(call('remove_member', { member: 'developer' }))
  await assert.rejects(call('remove_member', { playbook, member: 'main' }), /main/)
  await call('post_message', { playbook, receivers: ['developer'], content: 'review' })
  await drain(call)
  const result = await call('remove_member', { playbook, member: 'developer' })
  assert.equal(result.removed, true)
  assert.deepEqual(
    (await call('read_members', { playbook })).members.map((m) => m.id),
    ['main'],
  )
})
