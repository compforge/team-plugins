import { lexer } from './marked.js'
import { messagesMarkdown, roleOf } from './board.js'
import { $, button, el, small, short, json, date, options } from './ui.js'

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

function progressLink(member, openProgress) {
  const report = member.progress
  const link = button(report.content ?? 'Open report', () => openProgress(member, report.messageId))
  link.setAttribute('aria-label', 'Open original progress report for ' + member.id)
  return link
}

function memberDetails(m, openProgress) {
  const card = el('div', 'member-details', el('strong', '', m.identity))
  card.popover = 'auto'
  const fields = el('dl', '')
  const field = (label, ...values) => fields.append(el('dt', '', label), el('dd', '', ...values))
  field('State', m.phase + ' · ' + m.pending + ' pending')
  if (m.busySince) field('Since', boardTime(m.busySince))
  if (m.activity) field('Activity', [m.activity.kind, m.activity.name].filter(Boolean).join(' · '))
  if (m.harness) field('Harness', [m.harness, m.harnessType].filter(Boolean).join(' · '))
  if (m.backend) field('Backend', m.backend)
  if (m.model) field('Model', m.model)
  for (const c of m.conditions) {
    const condition = el('div', '', [c.status, c.reason, c.message].filter(Boolean).join(' · '))
    condition.append(el('small', '', 'Changed ', boardTime(c.lastTransitionTime)))
    if (c.lastProbeTime) condition.append(el('small', '', 'Checked ', boardTime(c.lastProbeTime)))
    field(c.type, condition)
  }
  field('Joined', boardTime(m.joinedAt))
  field('Last delivery', boardTime(m.lastDeliveryAt))
  field('Last activity', boardTime(m.lastActivityAt))
  field('Last reminder', boardTime(m.lastReminderAt))
  card.append(fields)
  const report = m.progress
  if (report) {
    const progress = el('div', 'member-progress', el('strong', '', 'Latest progress'))
    const context = [report.task, report.where].filter(Boolean).join(' · ')
    if (context) progress.append(small(context))
    progress.append(
      progressLink(m, openProgress),
      el(
        'div',
        'row',
        boardTime(report.reportedAt),
        button('History', () => openProgress(m)),
      ),
    )
    card.append(progress)
  }
  return card
}

// Keep the roster visible beside the card when there's room. The top layer escapes panel scrolling.
function placeCard(row, card) {
  const r = row.getBoundingClientRect()
  const panel = row.parentElement.getBoundingClientRect()
  if (r.bottom < Math.max(panel.top, 0) || r.top > Math.min(panel.bottom, innerHeight))
    return card.hidePopover()
  const space = innerWidth - r.right - 8
  const beside = space >= 340
  const below = innerHeight - r.bottom
  card.style.width = Math.min(420, beside ? space : innerWidth - 16) + 'px'
  card.style.left = (beside ? r.right : Math.min(r.left, innerWidth - card.offsetWidth - 8)) + 'px'
  card.style.maxHeight = (beside ? innerHeight - 16 : Math.max(r.top, below) - 8) + 'px'
  card.style.top =
    (beside
      ? Math.max(8, Math.min(r.top, innerHeight - card.offsetHeight - 8))
      : below >= r.top
        ? r.bottom
        : r.top - card.offsetHeight) + 'px'
}

function repositionMember() {
  const card = $('.member-details:popover-open')
  if (card) placeCard(card.parentElement, card)
}
window.addEventListener('resize', repositionMember)
window.addEventListener('scroll', repositionMember)

function memberRow(board, m, openTime, openProgress) {
  const name = button(m.id, () => openTime(board.multi ? m : board, '', m.id))
  const address = el('div', 'member-address', ...(board.multi ? [team(m.playbook)] : []), name)
  const state = el('span', 'badge ' + (m.phase === 'idle' ? 'quiet' : ''), m.phase)
  if (m.pending) state.append(' · ' + m.pending + ' pending')
  const preview = m.progress ? progressLink(m, openProgress) : small('—')
  const card = memberDetails(m, openProgress)
  const more = el('button', 'member-more', '···')
  more.popoverTargetElement = card
  more.setAttribute('aria-label', 'Details for ' + m.identity)
  const row = el('div', 'member-row', address, state, preview, more, card)
  row.dataset.member = m.identity
  let timer
  card.onbeforetoggle = () => clearTimeout(timer)
  card.ontoggle = () => {
    if (card.matches(':popover-open')) placeCard(row, card)
  }
  row.onpointerenter = (e) => {
    if (e.pointerType === 'mouse')
      timer = setTimeout(() => {
        if (row.isConnected && !$('.member-details:popover-open')) card.showPopover()
      }, 180)
  }
  row.onpointerleave = (e) => {
    clearTimeout(timer)
    if (e.pointerType === 'mouse' && !row.matches(':focus-within')) card.hidePopover()
  }
  row.addEventListener('focusin', (e) => {
    if (e.target.matches(':focus-visible') && e.target !== more) card.showPopover()
  })
  row.addEventListener('focusout', (e) => {
    if (!row.contains(e.relatedTarget)) card.hidePopover()
  })
  return row
}

// Live updates rebuild the Board. Follow the same member across reordering and multi-Board views.
export function rememberMember() {
  const card = $('.member-details:popover-open')
  if (!card) return
  const row = card.parentElement
  const focus = row.contains(document.activeElement) ? document.activeElement : undefined
  const scroll = card.scrollTop
  const listScroll = row.parentElement.scrollTop
  return () => {
    const next = $('.member-row[data-member="' + CSS.escape(row.dataset.member) + '"]')
    if (!next) return
    next.parentElement.scrollTop = listScroll
    const details = next.querySelector('.member-details')
    details.showPopover()
    placeCard(next, details)
    details.scrollTop = scroll
    if (focus) {
      const target = [...next.querySelectorAll('button')].find(
        (b) => b.className === focus.className && b.textContent === focus.textContent,
      )
      target?.focus({ preventScroll: true })
    }
  }
}

// @spec A Board spans activations. Filtering or exporting messages leaves members and open goals intact.
// @link docs/observation.md#查看-board
export function current({ board, path, read, controls, openTime, openProgress, conversation }) {
  const members = el('section', 'panel members', el('h2', '', 'Members · ' + board.members.length))
  members.onscroll = repositionMember
  for (const m of board.members) members.append(memberRow(board, m, openTime, openProgress))
  if (!board.members.length) members.append(small('No members.'))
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
