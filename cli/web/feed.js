import { lexer } from './marked.js'
import { fields, messagesMarkdown } from './board.js'
import { $, button, el, small, role, detail, json, date, panel, table } from './ui.js'

// Treat post text as untrusted. Render only local formatting. No raw HTML,
// images, links, attributes or external requests come from the payload.
function format(tokens) {
  return tokens.flatMap((t) => {
    const children = () => (t.tokens ? format(t.tokens) : [t.text ?? t.raw])
    switch (t.type) {
      case 'space':
        return []
      case 'br':
        return el('br', '')
      case 'code':
        return el('pre', '', t.text)
      case 'codespan':
        return el('code', 'inline', t.text)
      case 'heading':
        return el('h4', '', ...children())
      case 'paragraph':
        return el('p', '', ...children())
      case 'blockquote':
        return el('blockquote', '', ...children())
      case 'strong':
      case 'em':
      case 'del':
        return el(t.type, '', ...children())
      case 'list':
        return el(t.ordered ? 'ol' : 'ul', '', ...t.items.map((i) => el('li', '', ...format(i.tokens))))
      case 'text':
        return children()
      case 'table': {
        const row = (cells, tag) => el('tr', '', ...cells.map((c) => el(tag, '', ...format(c.tokens))))
        return el('table', '', row(t.header, 'th'), ...t.rows.map((r) => row(r, 'td')))
      }
      default:
        return t.raw
    }
  })
}
function valueNode(value) {
  if (value === undefined) return small('Content omitted')
  if (typeof value !== 'string') return json(value)
  if (!value.trim()) return json(value)
  try {
    return el('div', 'prose', ...format(lexer(value, { breaks: true })))
  } catch {
    return el('pre', '', value)
  }
}
function boardTime(value) {
  if (!value) return '—'
  const time = el('time', '', date(value))
  time.dateTime = time.title = value
  return time
}

// @spec A Board spans activations. Filtering or exporting messages leaves members and open goals intact.
// @link docs/observation.md#reading-the-board
export function current({ board, controls, openHistory, openTime, runs }) {
  const members = el('section', 'panel', el('h2', '', 'Members · ' + board.members.length))
  members.append(
    board.members.length
      ? table(
          ['Member', 'State', 'Joined / Last wake', 'Active / Reminder', 'Last progress'],
          board.members.map((m) => [
            el(
              'div',
              '',
              button(m.id === 'main' && m.role !== 'leader' ? 'main as ' + m.role : m.id, () =>
                openHistory('', m.identity),
              ),
              el('br', ''),
              small(m.identity),
            ),
            el('span', 'badge ' + (m.state === 'idle' ? 'quiet' : ''), m.state),
            el('div', '', boardTime(m.joinedAt), el('br', ''), small(boardTime(m.lastWakeAt))),
            el('div', '', boardTime(m.lastActiveAt), el('br', ''), small(boardTime(m.lastHeartbeatAt))),
            boardTime(m.lastProgressAt),
          ]),
        )
      : small('No members.'),
  )
  const goals = el('section', 'panel', el('h2', '', 'Goals · ' + board.goals.length))
  if (!board.goals.length) goals.append(small('No open goals.'))
  else
    goals.append(
      el(
        'ol',
        '',
        ...board.goals.map((goal) => el('li', '', boardTime(goal.createdAt), el('br', ''), goal.text)),
      ),
    )
  const posts = board.messages
  $('#board').append(el('div', 'zones', members, goals), el('h2', '', 'Messages · ' + posts.length))
  const {
    person,
    kind: topic,
    match,
  } = controls(
    [],
    posts.map((p) => p.by),
    posts.map((p) => p.topic),
    'All topics',
    'All publishers',
  )
  const kind = $('#kind').value
  const selected = posts.filter(
    (p) =>
      (!person || p.by === person) &&
      (!topic || p.topic === topic) &&
      (!kind || p.kind === kind) &&
      match(p),
  )
  $('#download').disabled = !selected.length
  $('#download').onclick = () => download(board, selected)
  if (!selected.length) {
    $('#content').append(small(posts.length ? 'No matching messages.' : 'No messages yet.'))
    return
  }
  const published = new Map(
    board.history.filter((op) => op.action === 'publish').map((op) => [op.detail.id, op]),
  )
  for (const e of selected) {
    const operation = published.get(e.id)
    const run = runs.find((r) => r.activationId === operation?.activationId)
    const author = e.asRole ? e.by + ' as ' + e.asRole : e.by
    const origin = el(
      'div',
      'row origin',
      small('Post ' + e.id),
      button('History →', () => openHistory(e.id)),
    )
    if (run) origin.append(button('Timeline →', () => openTime(run, e.id)))
    const post = el(
      'article',
      'panel',
      el(
        'div',
        'row post-head',
        role(author),
        ...(e.topic === e.kind ? [] : [el('code', 'topic', e.topic)]),
        el('span', 'badge', e.kind),
        boardTime(e.createdAt),
        copy(board, e),
      ),
      origin,
    )
    post.dataset.id = e.id
    for (const [name, value] of fields(e.input))
      post.append(el('div', 'field', el('strong', '', name), valueNode(value)))
    $('#content').append(post)
  }
}

export function history({ board, controls, runs, openTime, openBoard }) {
  const {
    person,
    kind: action,
    match,
  } = controls(
    [],
    board.history.map((op) => op.identity),
    board.history.map((op) => op.action),
    'All actions',
    'All actors',
  )
  const zone = $('#zone').value
  const rows = []
  for (const [i, op] of board.history.entries()) {
    if (
      (person && op.identity !== person) ||
      (zone && op.zone !== zone) ||
      (action && op.action !== action) ||
      !match(op)
    )
      continue
    const run = runs.find((r) => r.activationId === op.activationId)
    const post = op.action === 'publish' ? op.detail : undefined
    const summary = post?.topic ?? op.detail?.text ?? JSON.stringify(op.detail) ?? '—'
    const info = detail('operation-' + i, [el('span', 'preview', summary)], json(op))
    if (post) info.append(button('Message →', () => openBoard(board, post.id)))
    if (run) info.append(button('Timeline →', () => openTime(run, post?.id ?? '', op.member)))
    rows.push([
      boardTime(op.time),
      el(
        'div',
        '',
        role(op.member === 'main' && op.role !== 'leader' ? 'main as ' + op.role : op.member),
        el('br', ''),
        small(op.identity),
      ),
      op.zone,
      el('code', 'topic', op.action),
      info,
    ])
  }
  const box = panel(
    'Operations · ' + rows.length,
    rows.length
      ? table(['Time', 'Actor', 'Zone', 'Action', 'Detail'], rows.reverse())
      : small(board.history.length ? 'No matching operations.' : 'No operations yet.'),
  )
  box.classList.add('history')
}
function download(board, entries) {
  const a = el('a', '')
  a.href = URL.createObjectURL(
    new Blob([messagesMarkdown(board, entries)], { type: 'text/markdown;charset=utf-8' }),
  )
  a.download = 'teamwork-board.md'
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}
function copy(board, entry) {
  const btn = button(
    'Copy',
    async () => {
      try {
        await navigator.clipboard.writeText(messagesMarkdown(board, [entry]))
        btn.textContent = 'Copied'
      } catch {
        btn.textContent = 'Copy unavailable'
      }
      setTimeout(() => (btn.textContent = 'Copy'), 1800)
    },
    'secondary',
  )
  return btn
}
