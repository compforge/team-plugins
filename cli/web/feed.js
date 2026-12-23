import { lexer } from './marked.js'
import { fields, messagesMarkdown } from './board.js'
import { $, button, el, small, short, role, json, date, table, options } from './ui.js'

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
export function current({ board, path, read, controls, openTime, conversation }) {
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
                openTime(board, '', m.id),
              ),
              el('br', ''),
              small(m.identity),
            ),
            el(
              'span',
              'badge ' + (m.phase === 'idle' ? 'quiet' : ''),
              [m.phase, m.current?.phase, m.pending ? m.pending + ' pending' : '']
                .filter(Boolean)
                .join(' · '),
            ),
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
  const count = board.matched === board.total ? board.total : board.matched + ' of ' + board.total
  $('#board').append(el('div', 'zones', members, goals), el('h2', '', 'Messages · ' + count))
  controls([], board.senders, board.topics, 'All topics', 'All senders')
  const roles = $('#role')
  options(roles, [['', 'All roles'], ...board.roles.map((name) => [name, name])], roles.value)
  $('#download').disabled = !board.matched
  $('#download').onclick = () => download(board, read)
  if (!board.matched) {
    $('#content').replaceChildren(small(board.total ? 'No matching messages.' : 'No messages yet.'))
    return
  }
  if (conversation?.path !== path) conversation = feed(path, read, openTime)
  conversation.update(board)
  return conversation
}

// Reflow after a width change can turn a short message into a collapsed one.
const overflow = new ResizeObserver((entries) => {
  for (const { target } of entries) {
    const toggle = target.nextElementSibling.querySelector('[aria-expanded]')
    toggle.hidden = !target.classList.contains('expanded') && target.scrollHeight <= target.clientHeight
  }
})

function message(board, post, openTime) {
  const id = small(short(post.id))
  id.title = post.id
  const header = el(
    'div',
    'row post-head',
    role(post.sender),
    small('as ' + post.role),
    ...(post.topic ? [el('code', 'topic', post.topic)] : []),
    el('span', 'badge', post.kind),
    boardTime(post.createdAt),
  )
  const body = el('div', 'post-body')
  const values = fields(post)
  for (const [name, value] of values) {
    if (values.length === 1 && name === 'content') body.append(valueNode(value))
    else body.append(el('div', 'field', el('strong', '', name), valueNode(value)))
  }
  const expand = button('Show more', () => {
    const full = body.classList.toggle('expanded')
    expand.textContent = full ? 'Show less' : 'Show more'
    expand.setAttribute('aria-expanded', String(full))
    if (!full) expand.scrollIntoView({ block: 'nearest' })
  })
  expand.setAttribute('aria-expanded', 'false')
  const timeline = button('Timeline →', () => openTime(board, post.id))
  const actions = el('div', 'row origin', expand, id, copy(board, post), timeline)
  const article = el('article', '', header, body, actions)
  article.dataset.id = post.id
  overflow.observe(body)
  return article
}

// @spec A reader above the bottom keeps their place until they choose to follow new posts.
// @case id=prepend,desc=load older matches,expect=the first visible message retains its offset
function feed(path, read, openTime) {
  const older = button('Load older messages', loadOlder)
  const list = el('div', 'messages', older)
  list.tabIndex = 0
  list.setAttribute('aria-label', 'Board messages')
  const jump = button('Jump to latest ↓', follow, 'jump')
  jump.hidden = true
  const panel = el('section', 'panel conversation', list, jump)
  $('#content').replaceChildren(panel)
  let before,
    latest,
    displayed = 0

  function insert(page, entries, prepend) {
    const { harness, session, playbook } = page
    const board = { harness, session, playbook }
    const articles = entries.map((post) => message(board, post, openTime))
    if (prepend) older.after(...articles)
    else list.append(...articles)
  }

  async function loadOlder() {
    if (!before || older.disabled) return
    older.disabled = true
    const cursor = before
    try {
      const page = await read(cursor)
      if (!list.isConnected || before !== cursor) return
      const height = list.scrollHeight
      insert(page, page.messages, true)
      before = page.before
      older.hidden = !before
      older.textContent = 'Load older messages'
      list.scrollTop += list.scrollHeight - height
    } catch {
      older.textContent = 'Unable to load earlier messages · Retry'
    } finally {
      older.disabled = false
    }
  }

  function follow() {
    const added = latest.matched - displayed
    // A burst can exceed a page. Restart at the latest page instead of stitching over a gap.
    if (!displayed || added > latest.messages.length) {
      list.replaceChildren(older)
      before = latest.before
      older.hidden = !before
      insert(latest, latest.messages, false)
    } else if (added) insert(latest, latest.messages.slice(-added), false)
    displayed = latest.matched
    jump.textContent = 'Jump to latest ↓'
    list.scrollTop = list.scrollHeight
    jump.hidden = true
  }
  const atBottom = () => list.scrollHeight - list.clientHeight - list.scrollTop < 8
  let pinned = true
  list.onscroll = () => {
    pinned = atBottom()
    if (pinned) {
      if (displayed < latest.matched) follow()
      jump.hidden = true
    } else {
      jump.hidden = false
      if (list.scrollTop < 64) void loadOlder()
    }
  }
  return {
    path,
    resize() {
      if (!pinned || !list.isConnected) return
      list.scrollTop = list.scrollHeight
      if (!$('#tools').contains(document.activeElement)) panel.scrollIntoView({ block: 'nearest' })
    },
    update(page) {
      latest = page
      const added = latest.matched - displayed
      if (!displayed || (added && atBottom())) follow()
      else if (added) {
        jump.textContent = added + ' new message' + (added === 1 ? '' : 's') + ' · Jump to latest ↓'
        jump.hidden = false
      }
    },
  }
}

async function download(board, read) {
  try {
    const pages = [board.messages]
    let cursor = board.before
    while (cursor) {
      const page = await read(cursor)
      pages.push(page.messages)
      cursor = page.before
    }
    const entries = pages.reverse().flat()
    const a = el('a', '')
    a.href = URL.createObjectURL(
      new Blob([messagesMarkdown(board, entries)], { type: 'text/markdown;charset=utf-8' }),
    )
    a.download = 'teamwork-board.md'
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  } catch (error) {
    $('#notice').textContent = 'Export failed. ' + error
  }
}
function copy(board, entry) {
  const btn = button('Copy', async () => {
    try {
      await navigator.clipboard.writeText(messagesMarkdown(board, [entry]))
      btn.textContent = 'Copied'
    } catch {
      btn.textContent = 'Copy unavailable'
    }
    setTimeout(() => (btn.textContent = 'Copy'), 1800)
  })
  return btn
}
