import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

async function connect(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'tw-codex-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  cpSync('examples/patch-review', join(cwd, '.agents/teams/patch-review'), { recursive: true })
  const plugin = resolve('dist/codex/plugins/teamwork')
  const config = JSON.parse(readFileSync(join(plugin, '.mcp.json'), 'utf8')).mcpServers.teamwork_leader
  const client = new Client({ name: 'codex-test', version: '1.0.0' })
  const env = {
    HOME: cwd,
    PATH: process.env.PATH,
    TEAMWORK_CODEX_ACP: fileURLToPath(new URL('member.mjs', import.meta.url)),
  }
  await client.connect(new StdioClientTransport({ ...config, cwd: plugin, env }))
  t.after(() => client.close())
  async function call(name, args = {}, threadId = 'first') {
    const result = await client.callTool({ name, arguments: args, _meta: { threadId } })
    if (result.isError) throw new Error(result.content[0].text)
    return JSON.parse(result.content[0].text)
  }
  return { call, activate: { name: 'patch-review', goal: 'Export data', cwd, source: 'project' } }
}

test(
  'Codex isolates simultaneous threads and rejects unbound tool calls',
  { timeout: 15000 },
  async (t) => {
    const { call, activate } = await connect(t)
    const { entries } = await call('team_list', { cwd: activate.cwd })
    assert.equal(entries[0].name, activate.name)
    await assert.rejects(call('team_activate', activate, ''), /threadId/)
    const first = await call('team_activate', activate)
    assert.match(first.instructions, /team_wait/)
    await assert.rejects(call('team_status', {}, 'other'), /No active Team/)
    const second = await call('team_activate', activate, 'other')
    assert.notEqual(first.activation, second.activation)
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
    const { call, activate } = await connect(t)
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
    const { call, activate } = await connect(t)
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
