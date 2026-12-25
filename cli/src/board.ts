import type { BoardSnapshot, Message } from '@compforge/teamwork'

// Board messages always carry local member addresses, including in multi-team exports.
export function roleOf(sender: string) {
  return sender === 'main' ? 'leader' : sender.split('@', 1)[0]!
}

export function fields(message: Message): [string, unknown][] {
  const data: [string, unknown][] = [['content', message.content]]
  if (message.receivers.length) data.push(['receivers', message.receivers])
  if (message.kind === 'progress' && message.where) data.push(['where', message.where])
  if (message.task) data.push(['task', message.task])
  if (message.replyTo) data.push(['replyTo', message.replyTo])
  return data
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

export function messagesMarkdown(
  board: BoardSnapshot,
  messages: (Message & { playbook?: string })[],
  includeCurrent = false,
) {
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
            m.phase,
            ...(m.harness
              ? [
                  'Harness ' + m.harness + ' (' + m.harnessType + ')',
                  'Backend ' + m.backend,
                  ...(m.model ? ['Model ' + m.model] : []),
                ]
              : []),
            m.joinedAt ? 'Joined ' + m.joinedAt : 'Not joined yet',
            m.pending + ' pending',
            ...m.conditions.map(
              (c) =>
                c.type +
                ' ' +
                c.status +
                ' (' +
                c.reason +
                ')' +
                (c.lastProbeTime ? ' checked ' + c.lastProbeTime : ''),
            ),
            ...(m.busySince ? ['Busy since ' + m.busySince] : []),
            ...(m.activity ? ['Activity ' + m.activity.kind + ' since ' + m.activity.startedAt] : []),
            'Last delivery ' + (m.lastDeliveryAt ?? '—'),
            'Last activity ' + (m.lastActivityAt ?? '—'),
            'Last progress ' + (m.progress?.reportedAt ?? '—'),
            'Last reminder ' + (m.lastReminderAt ?? '—'),
          ].join(' · '),
      )
    lines.push('', '## Goals', '')
    for (const goal of board.goals) lines.push(goal.createdAt, '', ...literal(goal.text))
  }
  lines.push('## Messages', '')
  for (const e of messages) {
    lines.push(
      '### ' +
        e.createdAt +
        ' · ' +
        (e.playbook && e.playbook !== board.playbook ? e.playbook + ' · ' : '') +
        e.sender +
        ' as ' +
        roleOf(e.sender) +
        (e.topic ? ' · ' + e.topic : ''),
      '',
      'Post ' + e.id + ' · ' + e.kind,
      '',
    )
    for (const [name, value] of fields(e)) {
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
