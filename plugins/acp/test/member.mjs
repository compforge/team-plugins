#!/usr/bin/env node
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

const client = new Client({ name: 'test-member', version: '1.0.0' })
let role
let revision = 0
const injected = Promise.withResolvers()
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
    return {
      protocolVersion: params.protocolVersion,
      agentCapabilities: { loadSession: true },
      _meta: { steering: { supported: true } },
    }
  if (method === 'session/load') {
    assert.equal(params.sessionId, 'test-session')
    if (existsSync('.missing-acp-session')) throw new Error('Unknown session')
    restored = true
  }
  if (method === 'session/new' || method === 'session/load') {
    const config = params.mcpServers.find((s) => s.name === 'teamwork')
    await client.connect(new StdioClientTransport({ command: config.command, args: config.args }))
    if (restored) return {}
    return {
      sessionId: existsSync('.missing-acp-session') ? 'other-session' : 'test-session',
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
  const input = params.prompt.at(-1).text
  const message = JSON.parse(input.split('\n').at(-1))
  if (method === '_session/steering') {
    assert.equal(params.sessionId, 'test-session')
    assert.equal(params._meta.steering.idleBehavior, 'promptRequired')
    injected.resolve(message)
    if (message.content === 'decline') return { outcome: 'idle' }
    if (message.content === 'missing outcome') return {}
    if (message.content === 'uncertain') throw new Error('reply lost')
    return { outcome: 'injected' }
  }
  assert.equal(method, 'session/prompt')
  if (message.content === 'await correction') {
    await call('post_message', { receivers: ['main'], content: 'ready for steer' })
    const correction = await injected.promise
    if (correction.content === 'decline') return { stopReason: 'end_turn' }
    await call('post_message', {
      receivers: ['main'],
      content: 'received ' + correction.id + ' ' + correction.content,
    })
    return { stopReason: 'end_turn' }
  }
  if (['decline', 'missing outcome'].includes(message.content)) {
    await call('post_message', { receivers: ['main'], content: 'followup ' + message.id })
    return { stopReason: 'end_turn' }
  }
  if (!role) {
    role = input.match(/You are (developer|reviewer)/)?.[1]
    assert.ok(role)
    const { tools } = await client.listTools()
    assert.deepEqual(tools.map((t) => t.name).sort(), [
      'post_message',
      'read_goals',
      'read_members',
      'read_messages',
    ])
    if (process.argv.includes('--expect-quick')) {
      assert.equal(process.env.TEAMWORK_TEST_HARNESS, 'external')
      assert.match(input, /You are developer@api\./)
      assert.deepEqual(
        (await call('read_goals', {})).goals.map((g) => g.text),
        ['Export data', 'Export API'],
      )
      assert.deepEqual(
        (await call('read_members', {})).members.map((m) => m.id),
        ['main', 'developer@api'],
      )
    }
  }
  if (input.includes('Verify resume')) {
    assert.equal(input.includes('Fresh session for'), !restored)
    await call('post_message', { receivers: ['main'], content: restored ? 'restored' : 'fresh' })
    return { stopReason: 'end_turn' }
  }
  if (input.includes('new assignment')) {
    assert.ok(restored)
    assert.doesNotMatch(input, /Fresh session for/)
    assert.match(input, /You are developer@api\./)
    assert.doesNotMatch(input, /fail this turn|Inspecting input/)
  } else assert.doesNotMatch(input, /Fresh session for/)
  const { message: post } = await call('post_message', {
    kind: 'progress',
    where: 'docs/input',
    content: 'Inspecting input',
  })
  assert.equal(post.kind, 'progress')
  assert.equal(post.where, 'docs/input')
  assert.match(post.sender, new RegExp('^' + role))
  if (input.includes('fail this turn')) return { stopReason: 'cancelled' }
  if (input.includes('wait for interruption')) {
    await new Promise((resolve) => setTimeout(resolve, 8000))
    return { stopReason: 'end_turn' }
  }
  if (role === 'developer') {
    if (!revision && !message.replyTo) {
      await call('post_message', { receivers: ['main'], content: 'Which format?' })
      return { stopReason: 'end_turn' }
    }
    assert.match(input, revision ? /reviews.changes_requested/ : /CSV/)
    await call('post_message', { topic: 'changes.ready', content: 'patch ' + ++revision })
  } else {
    assert.match(input, /changes.ready/)
    const changes = await call('read_messages', { topic: 'changes.ready', role: 'developer', limit: 1 })
    assert.equal(message.content, 'patch ' + ++revision)
    assert.equal(changes.messages[0].id, message.id)
    await call('post_message', {
      topic: revision === 1 ? 'reviews.changes_requested' : 'reviews.approved',
      content: 'review ' + revision,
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
    const pending = handle(method, params)
    if (method === 'session/prompt') {
      pending.then(
        (result) => send({ id, result }),
        (e) => send({ id, error: { code: -32603, message: String(e) } }),
      )
      continue
    }
    send({ id, result: await pending })
  } catch (e) {
    send({ id, error: { code: -32603, message: String(e) } })
  }
}
await client.close()
