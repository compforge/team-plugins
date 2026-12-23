import { connect } from 'node:net'
import { hookPath, maxHookLength } from './hook-path.js'

// Codex supplies the full hook envelope on stdin. Forward only the human text.
async function forward() {
  if (process.env.TEAMWORK_OBSERVATION === 'off') return
  let raw = ''
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    raw += chunk
    if (raw.length > maxHookLength) return
  }
  const { session_id, agent_id, hook_event_name, prompt } = JSON.parse(raw)
  if (!session_id || typeof session_id !== 'string' || agent_id) return
  if (hook_event_name !== 'UserPromptSubmit') return
  const signal =
    typeof prompt === 'string' && process.env.TEAMWORK_OBSERVATION !== 'metadata'
      ? 'input ' + prompt
      : 'input'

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
