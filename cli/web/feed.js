import { lexer } from './marked.js'
import { fields, markdown } from './board.js'
import { $, button, el, small, role, detail, json, date, short, panel } from './ui.js'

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
function download(entries) {
  const a = el('a', '')
  a.href = URL.createObjectURL(new Blob([markdown(entries)], { type: 'text/markdown;charset=utf-8' }))
  a.download = 'teamwork-board.md'
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}
function copy(entry) {
  const btn = button(
    'Copy',
    async () => {
      try {
        await navigator.clipboard.writeText(markdown([entry]))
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
export function feed({ posts, controls, openTime }) {
  const messageKind = $('#kind').value
  const {
    mode,
    person,
    kind: topic,
    match,
  } = controls(
    ['Feed', 'Inspect'],
    posts.map((p) => p.role),
    posts.map((p) => p.topic),
    'All topics',
    'All publishers',
  )
  const selected = posts.filter(
    (p) =>
      (!person || p.role === person) &&
      (!topic || p.topic === topic) &&
      (!messageKind || p.kind === messageKind) &&
      match(p),
  )
  $('#download').disabled = !selected.length
  $('#download').onclick = () => download(selected)
  if (!selected.length) {
    $('#content').append(small(posts.length ? 'No matching messages.' : 'No messages recorded.'))
    return
  }
  const box = mode
    ? panel('Post details', small('Readers include list and search results.'))
    : $('#content')
  for (const e of selected) {
    const provenance =
      (e.playbook ?? 'Unknown') +
      ' · Session ' +
      short(e.session) +
      ' · Activation ' +
      short(e.activationId)
    const author = e.asRole ? e.role + ' as ' + e.asRole : e.role
    const badges = [
      role(author),
      el('code', 'topic', e.topic),
      el('span', 'badge', e.kind),
      el('time', '', date(e.time)),
    ]
    const origin = button(provenance, () => openTime(e, e.postId))
    origin.title = 'Session ' + e.session + ' · Activation ' + e.activationId
    const by = button(author, () => openTime(e, e.batchId ?? '', e.batchId ? undefined : e.role), 'role')
    const refs = el(
      'div',
      'row foot',
      small('Subscribers · ' + (e.subscribers.join(', ') || '—')),
      small('Readers · ' + (e.readers.join(', ') || '—')),
      ...e.batches.map((b) =>
        button((b.steeredAt ? 'Steered → ' : '→ ') + b.role + ' · ' + short(b.batchId), () =>
          openTime(e, b.batchId),
        ),
      ),
    )
    const id = JSON.stringify([e.session, e.activationId, e.postId])
    if (mode) {
      box.append(detail(id, [...badges, small(provenance)], origin, refs, json(e), copy(e)))
      continue
    }
    const post = el(
      'article',
      'panel',
      el('div', 'row post-head', by, ...badges.slice(1), copy(e)),
      el('div', 'row origin', origin, small('Post ' + short(e.postId))),
    )
    post.dataset.id = id
    for (const [name, value] of fields(e.input))
      post.append(el('div', 'field', el('strong', '', name), valueNode(value)))
    post.append(refs)
    box.append(post)
  }
}
