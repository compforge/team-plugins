#!/usr/bin/env node
import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

const client = new Client({ name: 'test-member', version: '1.0.0' })
let role
let revision = 0
let restored = false
let selected
function send(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
}
async function call(name, args) {
  const res = await client.callTool({ name, arguments: args })
  assert.ok(!res.isError, JSON.stringify(res))
  return JSON.parse(res.content[0].text)
}
async function handle(method, params) {
  if (method === 'initialize')
    return { protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true } }
  if (method === 'session/load') {
    assert.equal(params.sessionId, 'test-session')
    if (process.argv.includes('--missing')) throw new Error('Unknown session')
    restored = true
  }
  if (method === 'session/new' || method === 'session/load') {
    const config = params.mcpServers.find((s) => s.name === 'teamwork')
    await client.connect(new StdioClientTransport({ command: config.command, args: config.args }))
    if (restored) return {}
    return {
      sessionId: process.argv.includes('--missing') ? 'other-session' : 'test-session',
      models: {
        currentModelId: 'standard',
        availableModels: [
          { modelId: 'standard', name: 'Standard' },
          { modelId: 'quick', name: 'Quick' },
        ],
      },
    }
  }
  if (method === 'session/set_model') {
    assert.equal(params.modelId, 'quick')
    selected = params.modelId
    return {}
  }
  if (process.argv.includes('--expect-quick')) assert.equal(selected, 'quick')
  assert.equal(method, 'session/prompt')
  const input = JSON.stringify(params.prompt)
  if (!role) {
    role = input.match(/You are (developer|reviewer)/)?.[1]
    assert.ok(role)
    const { tools } = await client.listTools()
    assert.ok(
      !tools.some((t) =>
        ['playbook_delegate', 'playbook_resolve_loop', 'board_add_goal', 'board_complete_goal'].includes(
          t.name,
        ),
      ),
    )
    if (process.argv.includes('--expect-quick')) {
      assert.match(input, /You are developer@api\./)
      const { operations } = await call('board_history', {})
      assert.ok(operations.some((op) => op.identity === 'patch-review/developer/api'))
      assert.deepEqual(
        (await call('board_goals', {})).goals.map((g) => g.text),
        ['Export data', 'Export API'],
      )
      assert.deepEqual(
        (await call('board_members', {})).members.map((m) => m.id),
        ['main', 'developer@api'],
      )
    }
  }
  const batch = input.match(/Current batch for playbook_progress: ([a-f0-9-]+)/)?.[1]
  assert.ok(batch)
  if (input.includes('Verify resume')) {
    assert.equal(input.includes('Fresh session for'), !restored)
    await call('playbook_ask', { question: restored ? 'restored' : 'fresh' })
    return { stopReason: 'end_turn' }
  }
  if (input.includes('new assignment')) {
    assert.ok(restored)
    assert.doesNotMatch(input, /Fresh session for/)
    assert.match(input, /You are developer@api\./)
    assert.doesNotMatch(input, /fail this turn|Inspecting input/)
  } else assert.doesNotMatch(input, /Fresh session for/)
  const { post } = await call('playbook_progress', { batch, text: 'Inspecting input' })
  assert.equal(post.kind, 'progress')
  assert.equal(post.role, role)
  assert.match(post.sender, new RegExp('^' + role))
  if (input.includes('fail this turn')) return { stopReason: 'cancelled' }
  if (input.includes('wait for interruption')) {
    await new Promise((resolve) => setTimeout(resolve, 8000))
    return { stopReason: 'end_turn' }
  }
  if (role === 'developer') {
    if (!revision && !input.includes('Leader answer')) {
      await call('playbook_ask', { question: 'Which format?' })
      return { stopReason: 'end_turn' }
    }
    assert.match(input, revision ? /reviews.changes_requested/ : /Leader answer.*CSV/)
    await call('submit-change', { text: 'patch ' + ++revision })
  } else {
    assert.match(input, /changes.ready/)
    const changes = await call('board_list', { topic: 'changes.ready', role: 'developer', limit: 1 })
    const change = await call('board_read', { id: changes.messages[0].id })
    assert.equal(change.input.text, 'patch ' + ++revision)
    await call(revision === 1 ? 'request-changes' : 'approve', {
      text: 'review ' + revision,
    })
  }
  send({
    method: 'session/update',
    params: {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: role + ' ' + revision },
      },
    },
  })
  return { stopReason: 'end_turn' }
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) continue
  try {
    send({ id, result: await handle(method, params) })
  } catch (e) {
    send({ id, error: { code: -32603, message: String(e) } })
  }
}
await client.close()
