import { connect } from 'node:net'
import { hookPath } from './hook-path.js'

// Codex supplies the full hook envelope on stdin. Only project the routing fields.
async function forward() {
  if (process.env.TEAMWORK_OBSERVATION === 'off') return
  let raw = ''
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    raw += chunk
    if (raw.length > 1024 * 1024) return
  }
  const { session_id, agent_id, hook_event_name, tool_name, tool_input } = JSON.parse(raw)
  if (!session_id || typeof session_id !== 'string' || agent_id) return
  let signal: string
  if (hook_event_name === 'UserPromptSubmit') signal = 'input'
  else if (hook_event_name === 'PostToolUse' && typeof tool_name === 'string') {
    const name = tool_name.replace(/^(?:collaboration|multi_agent_v1)[._]*/, '')
    const target = tool_input?.target ?? tool_input?.id
    if (typeof target !== 'string' || !/^(?:\/root\/)?[a-zA-Z0-9_-]{1,128}$/.test(target)) return
    let action: string
    switch (name) {
      case 'send_message':
        action = 'message'
        break
      case 'followup_task':
        action = 'followup'
        break
      case 'interrupt_agent':
        action = 'interrupt'
        break
      case 'send_input':
        action = tool_input.interrupt === true ? 'interrupt' : 'message'
        break
      default:
        return
    }
    signal = action + ' ' + target.replace(/^\/root\//, '')
  } else return

  const socket = connect(hookPath(session_id))
  socket.on('error', () => socket.destroy())
  socket.setTimeout(250, () => socket.destroy())
  socket.once('connect', () => socket.end(signal))
}

// Hooks are observational. Missing listeners and malformed input never affect a turn.
try {
  await forward()
} catch {}
console.log('{}')
