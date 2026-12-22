import type { BoardSnapshot, PlaybookEvent, Post, summarize } from '@compforge/teamwork'

type Run = ReturnType<typeof summarize>[number]
type RecordedPost = Extract<PlaybookEvent, { type: 'board.published' }>
type Entry = RecordedPost & {
  playbook?: string
  session: string
  readers: string[]
  batches: { role: string; batchId: string; steeredAt?: string }[]
}

/**
 * @spec Resolve post references within the recorded activation. Never count persistent messages as observed events.
 * @case id=board-scope,desc=Two activations reuse a post ID,expect=Readers stay separate
 * @link docs/observation.md
 */
export function boardPosts(session: string, events: PlaybookEvent[], runs: Run[]) {
  const index = new Map(runs.map((run) => [run.activationId, { run, posts: new Map<string, Entry>() }]))
  const entries: Entry[] = []
  for (const e of events) {
    const group = index.get(e.activationId)
    if (!group) continue
    if (e.type === 'board.published') {
      const entry: Entry = {
        ...e,
        kind: e.kind ?? 'collaboration',
        playbook: group.run.playbook,
        session,
        readers: [],
        batches: [],
      }
      entries.push(entry)
      group.posts.set(e.postId, entry)
    }
    if (e.type === 'board.read') {
      for (const id of e.postIds) {
        const post = group.posts.get(id)
        if (post && !post.readers.includes(e.role)) post.readers.push(e.role)
      }
    }
  }
  for (const { run, posts } of index.values()) {
    for (const { batchId, role, triggers } of run.batches) {
      for (const t of triggers) {
        if (t.kind === 'subscription')
          posts.get(t.postId)?.batches.push({ role, batchId, steeredAt: t.steeredAt })
      }
    }
  }
  return entries
}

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
