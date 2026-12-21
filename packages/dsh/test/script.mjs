import { LlmAdapter } from '@deepseek-ai/dsh-llm'
export class Script extends LlmAdapter {
  requests = []
  providerInfo(id) {
    return { id, name: id }
  }
  async listModels(provider) {
    return [{ provider, id: 'script', name: 'Script', inputModalities: ['text'] }]
  }
  constructor(reply) {
    super()
    this.reply = reply
  }
  async resolveModel(provider, model) {
    return { provider, name: model, id: model }
  }
  async *stream(request) {
    this.requests.push(request)
    const { sessionId, messages } = request
    const text = JSON.stringify(messages)
    const turn = this.requests.filter((r) => r.sessionId === sessionId).length
    const call = (name, args) => ({
      type: 'tool-call',
      id: 'call-' + this.requests.length,
      name,
      arguments: JSON.stringify(args),
    })
    const result = this.reply({ sessionId, turn, text, call, messages }) ?? {
      type: 'text',
      text: 'done',
    }
    yield { type: 'block-start', index: 0, blockType: result.type }
    yield result.type === 'text'
      ? { type: 'text-delta', index: 0, text: result.text }
      : {
          type: 'tool-call-delta',
          index: 0,
          id: result.id,
          name: result.name,
          argumentsDelta: result.arguments,
        }
    yield { type: 'block-end', index: 0, block: result }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }
    yield { type: 'finish', reason: { kind: result.type === 'text' ? 'stop' : 'tool-calls' } }
  }
}

export const reviewScript = ({ turn, text, call }) => {
  if (!text.includes('You are developer') && !text.includes('You are reviewer')) {
    if (turn === 1)
      return call('team_activate', { name: 'patch-review', goal: 'Add dates', source: 'project' })
    if (turn === 2) return call('team_delegate', { member: 'developer', task: 'Implement date filter' })
    if (turn === 4) return call('team_status', {})
    if (turn === 5 && text.includes('All members are idle'))
      return { type: 'text', text: 'Returned to Leader' }
    if (turn === 6) return call('team_exit', {})
  } else if (text.includes('You are developer')) {
    if (turn === 1 || turn === 3)
      return call('board_post', { topic: 'changes.ready', text: turn === 1 ? 'patch A' : 'patch B' })
  } else if (text.includes('You are reviewer')) {
    if (turn === 1 || turn === 4) return call('board_read', { channel: 'changes' })
    if (turn === 2)
      return call('board_post', { topic: 'reviews.changes_requested', text: 'Missing case' })
    if (turn === 5) return call('board_post', { topic: 'reviews.approved', text: 'Approved patch B' })
  }
}
