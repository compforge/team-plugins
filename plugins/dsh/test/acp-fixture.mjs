// Deterministic ACP peer. Each revision goes through the real stdio MCP bridge.
import { existsSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import assert from 'node:assert/strict'

const client = new Client({ name: 'test-coder', version: '0.1.0' })
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const noMcp = process.argv[2] === '--no-mcp'
let revision = 0
async function handle(method, params) {
  if (method === 'initialize' && !noMcp && process.argv[2] && !existsSync(process.argv[2])) {
    writeFileSync(process.argv[2], '')
    throw new Error('First handshake failed')
  }
  if (method === 'initialize')
    return { protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true } }
  if (method === 'session/new') {
    if (noMcp) return { sessionId: 'without-tools' }
    const server = params.mcpServers.find((s) => s.name === 'teamwork')
    await client.connect(new StdioClientTransport({ command: server.command, args: server.args }))
    return { sessionId: 'persistent-coder' }
  }
  if (method === 'session/prompt') {
    if (noMcp) return { stopReason: 'end_turn' }
    assert.equal(params.sessionId, 'persistent-coder')
    const { tools } = await client.listTools()
    assert.deepEqual(tools.map((t) => t.name).sort(), [
      'post_message',
      'read_goals',
      'read_members',
      'read_messages',
    ])
    const call = async (name, args) => {
      const result = await client.callTool({ name, arguments: args })
      assert.ok(!result.isError, result.content[0].text)
      return JSON.parse(result.content[0].text)
    }
    const raw = JSON.stringify(params.prompt)
    const id = [...raw.matchAll(/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/g)].at(-1)[0]
    const [message] = (await call('read_messages', { ids: [id] })).messages
    const input = raw + ' ' + message.content
    if (message.content === 'inspect') {
      assert.equal(message.kind, 'question')
      await call('post_message', { kind: 'answer', replyTo: message.id, content: 'checked' })
      return { stopReason: 'end_turn' }
    }
    if (!revision) assert.match(input, /You are developer/)
    else {
      assert.equal(message.topic, 'reviews.changes_requested')
      assert.equal(message.content, 'Missing case')
    }
    await call('post_message', { kind: 'progress', content: 'Checking revision' })
    const patch = revision++ === 0 ? 'patch A' : 'patch B'
    await call('post_message', { topic: 'changes.ready', content: patch })
    send({
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Published ' + patch },
        },
      },
    })
    return { stopReason: 'end_turn' }
  }
  throw new Error('Unsupported method ' + method)
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) continue
  try {
    send({ id, result: await handle(method, params) })
  } catch (error) {
    send({ id, error: { code: -32603, message: String(error) } })
  }
}
await client.close()
