import type { PlaybookEvent, summarize } from '@compforge/teamwork'

type Run = ReturnType<typeof summarize>[number]
type Post = Extract<PlaybookEvent, { type: 'board.published' }>
type Entry = Post & {
  playbook?: string
  session: string
  readers: string[]
  batches: { role: string; batchId: string; steeredAt?: string }[]
}

/**
 * @spec Resolve post references within one activation, even in a combined feed.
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
export function markdown(entries: Entry[]) {
  const lines = ['# Teamwork Board', '']
  for (const e of entries) {
    lines.push(
      '## ' + e.time + ' · ' + e.role + (e.asRole ? ' as ' + e.asRole : '') + ' · ' + e.topic,
      '',
      [
        e.playbook ?? 'Unknown',
        'Session ' + e.session,
        'Activation ' + e.activationId,
        'Post ' + e.postId,
        e.kind,
      ].join(' · '),
      '',
    )
    for (const [name, value] of fields(e.input)) {
      const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
      let fence = '~~~'
      for (const [sequence] of (text ?? '').matchAll(/~+/g)) {
        if (sequence.length >= fence.length) fence = sequence + '~'
      }
      lines.push(
        '### ' + name.replace(/[^a-zA-Z0-9 _-]/gu, (c) => '&#' + c.codePointAt(0) + ';'),
        '',
        fence + (typeof value === 'string' ? 'text' : 'json'),
        text ?? 'Content omitted',
        fence,
        '',
      )
    }
  }
  return lines.join('\n')
}
