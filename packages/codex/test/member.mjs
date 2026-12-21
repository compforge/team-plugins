#!/usr/bin/env node
import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

const client = new Client({ name: 'test-member', version: '1.0.0' })
let role
let revision = 0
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
  if (method === 'session/new') {
    const config = params.mcpServers.find((s) => s.name === 'teamwork')
    await client.connect(new StdioClientTransport({ command: config.command, args: config.args }))
    return {
      sessionId: 'test-session',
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
    assert.doesNotMatch(JSON.stringify(await client.listTools()), /team_delegate/)
  }
  if (input.includes('wait for interruption')) {
    await new Promise((resolve) => setTimeout(resolve, 8000))
    return { stopReason: 'end_turn' }
  }
  if (role === 'developer') {
    if (!revision && !input.includes('Leader answer')) {
      await call('team_ask', { question: 'Which format?' })
      return { stopReason: 'end_turn' }
    }
    assert.match(input, revision ? /reviews.changes_requested/ : /Leader answer.*CSV/)
    await call('submit-change', { text: 'patch ' + ++revision })
  } else {
    assert.match(input, /changes.ready/)
    const changes = await call('board_list', { topic: 'changes.ready' })
    assert.match(JSON.stringify(changes), new RegExp('patch ' + ++revision))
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
