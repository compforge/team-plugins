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
    const text = JSON.stringify(params.prompt)
    if (text.includes('Spec 0.4.')) {
      const { tools } = await client.listTools()
      assert.deepEqual(tools.map((t) => t.name).sort(), [
        'read_goals',
        'read_members',
        'read_messages',
        'send_message',
      ])
      const page = await client.callTool({ name: 'read_messages', arguments: { receiver: 'developer' } })
      const [request] = JSON.parse(page.content[0].text).messages
      const data = await client.callTool({ name: 'read_messages', arguments: { ids: [request.id] } })
      assert.equal(JSON.parse(data.content[0].text).messages[0].content, 'inspect')
      const answer = await client.callTool({
        name: 'send_message',
        arguments: { replyTo: request.id, content: 'checked' },
      })
      assert.ok(!answer.isError)
      return { stopReason: 'end_turn' }
    }
    if (!revision) {
      assert.match(text, /You are developer/)
      const { tools } = await client.listTools()
      assert.ok(tools.some((t) => t.name === 'submit-change' && t.inputSchema.required.includes('text')))
      assert.ok(!tools.some((t) => t.name === 'approve'))
    } else {
      assert.match(text, /reviews.changes_requested/)
      const answer = await client.callTool({
        name: 'board_list',
        arguments: { topic: 'reviews.changes_requested', role: 'reviewer', limit: 1 },
      })
      const [review] = JSON.parse(answer.content[0].text).messages
      const post = await client.callTool({ name: 'board_read', arguments: { id: review.id } })
      assert.equal(JSON.parse(post.content[0].text).input.text, 'Missing case')
    }
    const batch = text.match(/Current batch for playbook_progress: ([a-f0-9-]+)/)?.[1]
    assert.ok(batch)
    const progress = await client.callTool({
      name: 'playbook_progress',
      arguments: { batch, text: 'Checking revision' },
    })
    assert.ok(!progress.isError)
    const patch = revision++ === 0 ? 'patch A' : 'patch B'
    const receipt = await client.callTool({
      name: 'submit-change',
      arguments: { text: patch },
    })
    assert.ok(!receipt.isError)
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
