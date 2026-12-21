import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

async function connect(t, id = 'first', acp = false) {
  const cwd = mkdtempSync(join(tmpdir(), 'tw-codex-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  cpSync('examples/patch-review', join(cwd, '.agents/teams/patch-review'), { recursive: true })
  const plugin = resolve('dist/codex/plugins/teamwork')
  const config = JSON.parse(readFileSync(join(plugin, '.mcp.json'), 'utf8')).mcpServers.teamwork_leader
  const client = new Client({ name: 'codex-test', version: '1.0.0' })
  const env = {
    HOME: cwd,
    PATH: process.env.PATH,
    ...(acp && { TEAMWORK_CODEX_ACP: fileURLToPath(new URL('member.mjs', import.meta.url)) }),
  }
  await client.connect(new StdioClientTransport({ ...config, cwd: plugin, env }))
  t.after(() => client.close())
  async function call(name, args = {}, threadId = id) {
    const result = await client.callTool({ name, arguments: args, _meta: { threadId } })
    if (result.isError) throw new Error(result.content[0].text)
    return JSON.parse(result.content[0].text)
  }
  return {
    call,
    close: () => client.close(),
    activate: { name: 'patch-review', goal: 'Export data', cwd, source: 'project' },
  }
}

test(
  'Codex isolates simultaneous threads and rejects unbound tool calls',
  { timeout: 15000 },
  async (t) => {
    const { call, activate } = await connect(t)
    const { entries } = await call('team_list', { cwd: activate.cwd })
    assert.equal(entries[0].name, activate.name)
    await assert.rejects(call('board_list'), /No active Team/)
    await assert.rejects(call('team_activate', activate, ''), /threadId/)
    const first = await call('team_activate', activate)
    assert.match(first.instructions, /team_wait/)
    await assert.rejects(call('team_status', {}, 'other'), /No active Team/)
    const second = await call('team_activate', activate, 'other')
    assert.notEqual(first.activation, second.activation)
    const child = await connect(t, 'developer')
    await child.call('team_join', { invitation: first.native[0].invitation })
    await child.call('board_post', { topic: 'changes.ready', text: 'only in the first thread' })
    assert.equal((await call('board_read', { channel: 'changes' })).messages.length, 1)
    assert.deepEqual((await call('board_read', { channel: 'changes' }, 'other')).messages, [])
    assert.equal((await call('team_status')).members[1].running, true)
    assert.equal((await call('team_status', {}, 'other')).members[1].running, false)
    await assert.rejects(
      call('board_post', { topic: 'reviews.approved', text: 'forged' }),
      /cannot write/,
    )
    await assert.rejects(call('team_activate', activate), /Exit the active/)
    await call('team_exit')
    await assert.rejects(call('board_list'), /No active Team/)
    assert.equal((await call('team_status', {}, 'other')).activation, second.activation)
    assert.deepEqual((await call('team_wait', {}, 'other')).notices, [])
    await call('team_exit', {}, 'other')
  },
)

test(
  'Bundled Codex MCP waits for a member question and two subscription-driven review rounds',
  { timeout: 30000 },
  async (t) => {
    const { call, activate } = await connect(t, 'first', true)
    await call('team_activate', activate)
    await call('team_delegate', { member: 'developer', task: 'Add export' })
    const blocked = await call('team_wait')
    assert.match(blocked.notices.join(' '), /Which format/, JSON.stringify(blocked))
    const questionId = Object.keys(blocked.questions)[0]
    await call('team_answer', { questionId, answer: 'CSV' })
    const idle = await call('team_wait')
    assert.match(idle.notices.join(' '), /idle/, JSON.stringify(idle))
    assert.deepEqual(
      idle.members.map((m) => m.lastResult),
      ['developer 2', 'reviewer 2'],
    )
    const reviews = await call('board_read', { channel: 'reviews' })
    assert.deepEqual(reviews.messages.map((m) => m.topic).sort(), [
      'reviews.approved',
      'reviews.changes_requested',
    ])
    await call('team_exit')
    await call('team_activate', activate)
    assert.deepEqual((await call('board_read', { channel: 'reviews' })).messages, [])
    await assert.rejects(call('team_answer', { questionId, answer: 'stale' }), /Unknown/)
    await call('team_exit')
  },
)

test(
  'A timed wait leaves the assignment running and exit releases a pending wait',
  { timeout: 20000 },
  async (t) => {
    const { call, activate } = await connect(t, 'first', true)
    const first = await call('team_activate', activate)
    await call('team_delegate', { member: 'developer', task: 'wait for interruption' })
    const pending = await call('team_wait', { seconds: 1 })
    assert.equal(pending.members[0].running, true, JSON.stringify(pending))
    assert.deepEqual(pending.notices, [])
    const interrupted = assert.rejects(call('team_wait'), /Team exited/)
    const exiting = await call('team_exit')
    assert.equal(exiting.closed, first.activation)
    await interrupted
    await assert.rejects(call('team_status'), /No active Team/)
  },
)

test(
  'Native children share the activation Board with the Leader across plugin processes',
  { timeout: 15000 },
  async (t) => {
    const { call, activate } = await connect(t, 'root')
    const { call: dev } = await connect(t, 'child-1')
    const { call: review } = await connect(t, 'child-2')
    const definition = join(activate.cwd, '.agents/teams/patch-review/TEAM.md')
    writeFileSync(
      definition,
      readFileSync(definition, 'utf8').replace(
        'write: []',
        'write: [changes]\n  subscribe: [reviews.approved]',
      ),
    )
    const { native } = await call('team_activate', activate)
    const [developer, reviewer] = native.map((m) => ({ invitation: m.invitation }))
    await assert.rejects(call('team_join', developer), /already bound/)
    const joined = await dev('team_join', developer)
    assert.match(joined.instructions, /You are developer.*Export data/)
    assert.equal((await review('team_join', reviewer)).role, 'reviewer')
    await assert.rejects(call('team_join', developer, 'intruder'), /already claimed/)
    await assert.rejects(dev('team_delegate', { member: 'reviewer', task: 'wrong' }), /No active Team/)
    await assert.rejects(dev('board_post', { topic: 'reviews.approved', text: 'wrong' }), /cannot write/)
    await call('board_post', { topic: 'changes.scope', text: 'CSV only' })
    assert.match((await dev('board_read', { channel: 'changes' })).messages[0].by, /:leader$/)
    await call('team_delegate', { member: 'developer', task: 'Fix export' })
    const work = await dev('team_next')
    assert.match(work.input, /Fix export/)
    const { questionId } = await dev('team_ask', { question: 'Which delimiter?' })
    assert.ok((await call('team_wait')).questions[questionId])
    await call('team_answer', { questionId, answer: 'comma' })
    const answer = await dev('team_next', { batch: work.batch, result: 'asked' })
    assert.match(answer.input, /comma/)
    await assert.rejects(dev('team_next', { batch: work.batch, result: 'duplicate' }), /current batch/)
    const ready = review('team_next')
    await dev('board_post', { topic: 'changes.ready', text: 'patch A' })
    const first = await ready
    assert.match(first.input, /changes.ready/)
    const revision = dev('team_next', { batch: answer.batch, result: 'A' })
    await review('board_post', { topic: 'reviews.changes_requested', text: 'test A' })
    const fix = await revision
    assert.match(fix.input, /reviews.changes_requested/)
    const recheck = review('team_next', { batch: first.batch, result: 'changes requested' })
    await dev('board_post', { topic: 'changes.ready', text: 'patch B' })
    const second = await recheck
    assert.match(second.input, /changes.ready/)
    await review('board_post', { topic: 'reviews.approved', text: 'B' })
    assert.match((await call('team_wait')).notices.join(' '), /reviews.approved/)
    const settled = await Promise.all([
      dev('team_next', { batch: fix.batch, result: 'B' }),
      review('team_next', { batch: second.batch, result: 'approved B' }),
    ])
    assert.ok(settled.every((s) => s.idle))
    assert.deepEqual(
      (await call('team_status')).members.map((m) => m.lastResult),
      ['B', 'approved B'],
    )
    await call('team_exit')
    await assert.rejects(review('board_read', { channel: 'changes' }))
    await call('team_activate', activate)
    assert.deepEqual((await call('board_read', { channel: 'changes' })).messages, [])
    await assert.rejects(call('team_join', reviewer, 'late'))
    await call('team_exit')
  },
)

test(
  'A lost native member fails its assignment and cannot be silently replaced',
  { timeout: 10000 },
  async (t) => {
    const { call, activate } = await connect(t, 'root')
    const child = await connect(t, 'worker')
    const { native } = await call('team_activate', activate)
    const invitation = native[0].invitation
    await child.call('team_join', { invitation })
    await call('team_delegate', { member: 'developer', task: 'Fix' })
    await child.call('team_next')
    await child.close()
    assert.match((await call('team_wait')).members[0].failure, /disconnected/)
    await assert.rejects(call('team_join', { invitation }, 'replacement'), /already claimed/)
    await call('team_exit')
  },
)

test(
  'Members without subscriptions join on first assignment and reuse the same idle session',
  { timeout: 10000 },
  async (t) => {
    const { call, activate } = await connect(t, 'ordinary')
    const path = join(activate.cwd, '.agents/teams/patch-review/members/developer.md')
    writeFileSync(
      path,
      readFileSync(path, 'utf8').replace('  subscribe: [reviews.changes_requested]', ''),
    )
    const { native } = await call('team_activate', activate)
    assert.deepEqual(
      native.map((m) => m.role),
      ['reviewer'],
    )
    const { native: assigned } = await call('team_delegate', {
      member: 'developer',
      task: 'Investigate',
    })
    const child = await connect(t, 'dev')
    await child.call('team_join', {
      invitation: assigned.find((m) => m.role === 'developer').invitation,
    })
    const batch = await child.call('team_next')
    assert.ok((await child.call('team_next', { batch: batch.batch, result: 'ready' })).idle)
    const follow = await call('team_delegate', { member: 'developer', task: 'Implement' })
    assert.deepEqual(
      follow.native.find((m) => m.role === 'developer'),
      { role: 'developer', thread: 'dev', state: 'idle' },
    )
    assert.match((await child.call('team_next')).input, /Implement/)
    await call('team_exit')
  },
)
