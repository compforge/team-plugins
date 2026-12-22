import type { BoardSnapshot, Post } from '@compforge/teamwork'

export function fields(input: unknown): [string, unknown][] {
  if (input && typeof input === 'object' && !Array.isArray(input) && Object.keys(input).length)
    return Object.entries(input)
  return [['Content', input]]
}

// Literal fences preserve multiline values, including embedded Markdown and HTML.
function literal(value: unknown) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  let fence = '~~~'
  for (const [sequence] of (text ?? '').matchAll(/~+/g)) {
    if (sequence.length >= fence.length) fence = sequence + '~'
  }
  return [fence + (typeof value === 'string' ? 'text' : 'json'), text ?? 'Content omitted', fence, '']
}

const heading = (board: BoardSnapshot) => [
  '# ' + board.playbook + ' Board',
  '',
  board.harness + ' · Session ' + board.session,
  '',
]

export function messagesMarkdown(board: BoardSnapshot, messages: Post[], includeCurrent = false) {
  const lines = heading(board)
  if (includeCurrent) {
    lines.push('## Members', '')
    for (const m of board.members)
      lines.push(
        '- ' +
          [
            m.identity,
            m.id,
            m.role,
            m.state,
            'Joined ' + m.joinedAt,
            'Last wake ' + (m.lastWakeAt ?? '—'),
          ].join(' · '),
      )
    lines.push('', '## Goals', '')
    for (const goal of board.goals) lines.push(goal.createdAt, '', ...literal(goal.text))
  }
  lines.push('## Messages', '')
  for (const e of messages) {
    lines.push(
      '### ' + e.createdAt + ' · ' + e.by + (e.asRole ? ' as ' + e.asRole : '') + ' · ' + e.topic,
      '',
      'Post ' + e.id + ' · ' + e.kind,
      '',
    )
    for (const [name, value] of fields(e.input)) {
      lines.push(
        '#### ' + name.replace(/[^a-zA-Z0-9 _-]/gu, (c) => '&#' + c.codePointAt(0) + ';'),
        '',
        ...literal(value),
      )
    }
  }
  return lines.join('\n')
}

export function historyMarkdown(board: BoardSnapshot, operations: BoardSnapshot['history']) {
  const lines = [...heading(board), '## History', '']
  for (const op of operations) {
    lines.push(
      '### ' + [op.time, op.identity, op.role, op.zone, op.action].join(' · '),
      '',
      'Activation ' + op.activationId,
      '',
    )
    if (op.detail !== undefined) lines.push(...literal(op.detail))
  }
  return lines.join('\n')
}
