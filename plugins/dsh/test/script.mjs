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

export const reviewScript = ({ turn, text, call, messages }) => {
  if (!text.includes('You are developer') && !text.includes('You are reviewer')) {
    if (turn === 1) return call('playbook_activate', { name: 'patch-review', goal: 'Add dates' })
    if (turn === 2)
      return call('post_message', { receivers: ['developer'], content: 'Implement date filter' })
    if (turn === 4) return call('read_members', {})
    if (messages.at(-1).source?.kind === 'user' && text.includes('Exit playbook'))
      return call('playbook_exit', {})
    if (text.includes('All members are idle')) return { type: 'text', text: 'Returned to Leader' }
  } else if (text.includes('You are developer')) {
    if (turn === 1 || turn === 3)
      return call('post_message', {
        topic: 'changes.ready',
        content: turn === 1 ? 'patch A' : 'patch B',
      })
  } else if (text.includes('You are reviewer')) {
    if (turn === 1 || turn === 4) return call('read_messages', { topic: 'changes.ready' })
    if (turn === 2)
      return call('post_message', { topic: 'reviews.changes_requested', content: 'Missing case' })
    if (turn === 5)
      return call('post_message', { topic: 'reviews.approved', content: 'Approved patch B' })
  }
}
