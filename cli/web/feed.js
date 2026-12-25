import { lexer } from './marked.js'
import { messagesMarkdown, roleOf } from './board.js'
import { $, button, el, small, short, json, date, table, options } from './ui.js'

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

function team(name) {
  const link = button(
    name,
    () => {
      const scope = $('#scope')
      scope.value = name
      scope.dispatchEvent(new Event('change'))
    },
    'team',
  )
  link.title = 'Open ' + name + ' Board'
  return link
}

function latestProgress(member, openProgress) {
  const report = member.progress
  if (!report) return '—'
  const context = [report.task, report.where].filter(Boolean).join(' · ')
  const link = button(report.content ?? 'Open report', () => openProgress(member, report.messageId))
  link.title = 'Open original progress report'
  return el(
    'div',
    'member-progress',
    ...(context ? [small(context)] : []),
    link,
    el(
      'div',
      'row',
      boardTime(report.reportedAt),
      button('History', () => openProgress(member)),
    ),
  )
}

// @spec A Board spans activations. Filtering or exporting messages leaves members and open goals intact.
// @link docs/observation.md#查看-board
export function current({ board, path, read, controls, openTime, openProgress, conversation }) {
  const members = el('section', 'panel', el('h2', '', 'Members · ' + board.members.length))
  members.append(
    board.members.length
      ? table(
          [
            'Member',
            'Harness / Backend / Model',
            'State',
            'Latest progress',
            'Conditions',
            'Joined / Last delivery',
            'Active / Reminder',
          ],
          board.members.map((m) => [
            board.multi
              ? el(
                  'div',
                  'row member-address',
                  team(m.playbook),
                  button(m.role + '/' + m.name, () => openTime(m, '', m.id)),
                )
              : el(
                  'div',
                  '',
                  button(m.id, () => openTime(board, '', m.id)),
                  el('br', ''),
                  small(m.identity),
                ),
            el(
              'div',
              '',
              m.harness ?? '—',
              el('br', ''),
              small([m.harnessType, m.backend, m.model].filter(Boolean).join(' · ')),
            ),
            el(
              'div',
              '',
              el(
                'span',
                'badge ' + (m.phase === 'idle' ? 'quiet' : ''),
                m.phase + (m.pending ? ' · ' + m.pending + ' pending' : ''),
              ),
              ...(m.busySince ? [el('div', '', small('Since ' + boardTime(m.busySince)))] : []),
              ...(m.activity
                ? [el('div', '', [m.activity.kind, m.activity.name].filter(Boolean).join(' · '))]
                : []),
            ),
            latestProgress(m, openProgress),
            el(
              'div',
              '',
              ...m.conditions.map((c) => {
                const line = el('div', '', c.type + ' ' + c.status)
                line.title = [c.reason, c.message, 'Changed ' + boardTime(c.lastTransitionTime)]
                  .filter(Boolean)
                  .join(' · ')
                if (c.lastProbeTime) line.append(' ', small('Checked ' + boardTime(c.lastProbeTime)))
                return line
              }),
            ),
            el('div', '', boardTime(m.joinedAt), el('br', ''), small(boardTime(m.lastDeliveryAt))),
            el('div', '', boardTime(m.lastActivityAt), el('br', ''), small(boardTime(m.lastReminderAt))),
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
        ...board.goals.map((goal) =>
          el(
            'li',
            '',
            el('div', 'row', ...(board.multi ? [team(goal.playbook)] : []), boardTime(goal.createdAt)),
            goal.text,
          ),
        ),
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

// Measure new posts before the feed restores its scroll position, then track width changes.
function updateExpansion(bodies) {
  const visible = bodies.map(
    (body) => body.classList.contains('expanded') || body.scrollHeight > body.clientHeight,
  )
  bodies.forEach((body, i) => {
    body.nextElementSibling.hidden = !visible[i]
  })
}
const overflow = new ResizeObserver((entries) => updateExpansion(entries.map((entry) => entry.target)))

function senderColor(sender) {
  let hash = 0
  for (const char of sender) hash = (31 * hash + char.codePointAt(0)) | 0
  return 'hsl(' + (hash % 360) + ' 52% 30%)'
}

// @spec Only explicit receivers belong in the address line. Topic subscriptions can change over time.
function messageHeader(post, toggle) {
  const sender = el('strong', '', post.sender)
  const header = el('div', 'row post-head', ...(post.playbook ? [team(post.playbook)] : []), sender)
  if (post.receivers.length) header.append(el('span', 'muted', '→ ' + post.receivers.join(', ')))
  if (post.topic) {
    const topic = button(
      '#' + post.topic,
      () => {
        const filter = $('#category')
        filter.value = post.topic
        filter.dispatchEvent(new Event('change'))
      },
      'link topic',
    )
    topic.title = 'Filter by topic'
    header.append(topic)
  }
  header.append(el('span', 'row post-tools', boardTime(post.createdAt), toggle))
  return header
}

function message(board, post, openTime) {
  const timeline = button('Timeline →', () => openTime(board, post.id))
  const details = el(
    'div',
    'row post-details',
    copy(board, post),
    timeline,
    small(
      [
        'Kind ' + post.kind,
        'Role ' + roleOf(post.sender),
        post.task && 'Task ' + post.task,
        'ID ' + post.id,
        post.replyTo && 'Reply to ' + post.replyTo,
      ]
        .filter(Boolean)
        .join(' · '),
    ),
  )
  details.hidden = true
  const toggle = button('•••', () => {
    details.hidden = !details.hidden
    toggle.setAttribute('aria-expanded', String(!details.hidden))
  })
  toggle.title = 'Message details and actions'
  toggle.setAttribute('aria-label', toggle.title)
  toggle.setAttribute('aria-expanded', 'false')
  const content = el('div', '', messageHeader(post, toggle), details)
  if (post.kind === 'progress' && (post.task || post.where))
    content.append(
      el(
        'div',
        'progress-context',
        [post.task && 'Task ' + post.task, post.where && 'Where ' + post.where]
          .filter(Boolean)
          .join(' · '),
      ),
    )
  if (post.replyTo) {
    const reply = button(
      '↳ Reply to ' + short(post.replyTo),
      () => {
        const original = document.getElementById('post-' + post.replyTo)
        original.focus({ preventScroll: true })
        original.scrollIntoView({ block: 'center' })
      },
      'link reply',
    )
    reply.dataset.reply = post.replyTo
    reply.title = 'Original outside the loaded messages'
    reply.disabled = true
    content.append(reply)
  }
  const body = el('div', 'post-body', valueNode(post.content))
  const expand = button('Show more', () => {
    const full = body.classList.toggle('expanded')
    expand.textContent = full ? 'Show less' : 'Show more'
    expand.setAttribute('aria-expanded', String(full))
    if (!full) expand.scrollIntoView({ block: 'nearest' })
  })
  expand.setAttribute('aria-expanded', 'false')
  content.append(body, expand)
  const avatar = el('span', 'avatar', post.sender[0].toUpperCase())
  avatar.setAttribute('aria-hidden', 'true')
  const article = el('article', '', avatar, content)
  article.style.setProperty(
    '--sender',
    senderColor(post.playbook ? post.playbook + '/' + post.sender : post.sender),
  )
  article.id = 'post-' + post.id
  article.tabIndex = -1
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
    const articles = entries.map((post) =>
      message(
        { harness: page.harness, session: page.session, playbook: post.playbook ?? page.playbook },
        post,
        openTime,
      ),
    )
    if (prepend) older.after(...articles)
    else list.append(...articles)
    updateExpansion(articles.map((article) => article.querySelector('.post-body')))
    for (const reply of list.querySelectorAll('.reply:disabled')) {
      if (!document.getElementById('post-' + reply.dataset.reply)) continue
      reply.disabled = false
      reply.title = 'Go to original message'
    }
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
    const overlap = latest.messages.at(-added - 1)
    if (
      !displayed ||
      added > latest.messages.length ||
      (added && latest.multi && (!overlap || list.lastElementChild?.id !== 'post-' + overlap.id))
    ) {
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
      if (!latest.multi && !$('#tools').contains(document.activeElement))
        panel.scrollIntoView({ block: 'nearest' })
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
