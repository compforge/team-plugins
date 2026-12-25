#!/usr/bin/env node
// A deterministic stdio peer for the bundled plugin. Record traffic only inside the test HOME.
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'

assert.equal(process.argv[2], 'app-server')
assert.ok(process.argv.includes('plugins.teamwork@teamwork.enabled=false'))
const file = (name) => join(process.env.HOME, name)
const home =
  process.env.TEAMWORK_TEST_MARKER === 'private-marker' ? process.env.CODEX_HOME : process.env.HOME
const settings = join(home, 'approvals.json')
const { config, defaults, sandbox, error } = existsSync(settings)
  ? JSON.parse(readFileSync(settings, 'utf8'))
  : { config: { approval_policy: 'never', approvals_reviewer: 'user' } }
const send = (obj) => console.log(JSON.stringify(obj))
let threadId, turnId
function finish(status = 'completed') {
  send({
    method: 'turn/completed',
    params: {
      threadId,
      turn: { id: turnId, status, items: [{ type: 'agentMessage', text: 'Verified' }] },
    },
  })
}
function tool(id, tool, args, turn = turnId) {
  send({ id, method: 'item/tool/call', params: { threadId, turnId: turn, tool, arguments: args } })
}
for await (const frame of createInterface({ input: process.stdin })) {
  const { method, params, id, result } = JSON.parse(frame)
  appendFileSync(file('rpc.log'), frame + '\n')
  const ok = (result) => send({ id, result })
  switch (method) {
    case 'initialize':
      ok({})
      break
    case 'model/list':
      assert.equal(params.includeHidden, true)
      if (params.cursor) ok({ data: [{ model: 'example' }] })
      else
        ok({
          data: [{ model: 'fast' }, ...(existsSync(file('new-model')) ? [{ model: 'new' }] : [])],
          nextCursor: 'more',
        })
      break
    case 'config/read':
      if (error) send({ id, error: { code: -32600, message: error } })
      else ok({ config })
      break
    case 'thread/unsubscribe':
      assert.equal(params.threadId, threadId)
      threadId = undefined
      ok({ status: 'unsubscribed' })
      break
    case 'thread/start':
    case 'thread/resume':
      if (params.ephemeral) {
        threadId = randomUUID()
        ok({ thread: { id: threadId, ephemeral: true }, sandbox: { type: 'readOnly' }, ...defaults })
        break
      }
      if (process.env.TEAMWORK_TEST_MARKER === 'private-marker')
        appendFileSync(join(process.env.CODEX_HOME, 'threads.log'), method + '\n')
      if (params.threadId && existsSync(file('missing'))) {
        send({
          id,
          error: { code: -32600, message: 'no rollout found for thread id ' + params.threadId },
        })
        break
      }
      threadId = params.threadId ?? randomUUID()
      ok({
        thread: { id: threadId },
        model: params.model ?? 'default-model',
        sandbox: { type: sandbox ?? 'workspaceWrite' },
      })
      break
    case 'mcpServerStatus/list':
      assert.equal(params.threadId, threadId)
      if (!existsSync(file('leak'))) ok({ data: [] })
      else if (!params.cursor) ok({ data: [], nextCursor: 'more' })
      else ok({ data: [{ name: 'teamwork_leader', tools: {} }] })
      break
    case 'turn/start': {
      assert.equal(params.threadId, threadId)
      turnId = randomUUID()
      const turn = { id: turnId, status: 'inProgress' }
      ok({ turn })
      send({ method: 'turn/started', params: { threadId, turn } })
      const input = params.input[0].text
      if (input.includes('"content":"disconnect"')) process.exit(1)
      if (input.includes('"content":"hold"')) {
        send({
          method: 'item/started',
          params: { threadId, turnId, item: { type: 'commandExecution', command: 'private' } },
        })
        break
      }
      if (input.includes('"content":"fail"')) {
        finish('failed')
        break
      }
      send({
        method: 'item/commandExecution/requestApproval',
        id: 'approval',
        params: { threadId, turnId },
      })
      send({ method: 'item/fileChange/requestApproval', id: 'file', params: { threadId, turnId } })
      send({
        method: 'item/permissions/requestApproval',
        id: 'permissions',
        params: { threadId, turnId },
      })
      send({ method: 'mcpServer/elicitation/request', id: 'elicitation', params: {} })
      tool('forbidden', 'write_goal', { action: 'upsert', text: 'wrong' })
      tool('foreign', 'read_goals', { playbook: 'other' })
      tool('otherMembers', 'read_members', { playbook: 'other' })
      tool('otherMessages', 'read_messages', { playbook: 'other' })
      tool('otherPost', 'post_message', { playbook: 'other', content: 'foreign' })
      tool('mixed', 'post_message', { receivers: ['main', 'other/developer'], content: 'cross' })
      tool('late', 'post_message', { content: 'late' }, 'old-turn')
      tool('directory', 'read_members', {})
      tool('goals', 'read_goals', {})
      tool(
        'post',
        'post_message',
        input.includes('"content":"publish patch"')
          ? { topic: 'changes.ready', content: 'patch' }
          : { receivers: ['main'], content: 'Evidence' },
      )
      break
    }
    case 'turn/steer':
      assert.equal(params.expectedTurnId, turnId)
      if (params.input[0].text.includes('decline'))
        send({ id, error: { code: -32600, message: 'no active turn to steer' } })
      else ok({ turnId })
      finish()
      break
    case 'turn/interrupt':
      assert.equal(params.turnId, turnId)
      ok({})
      finish('interrupted')
      break
    case undefined:
      if (id === 'post') {
        assert.equal(result.success, true)
        finish()
        tool('after', 'post_message', { content: 'after completion' })
      }
      break
  }
}
