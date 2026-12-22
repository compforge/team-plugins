import { $, button, el, metrics, panel, small, short, date, table, unique, options } from './ui.js'
import { boardPosts } from './board.js'
import { feed } from './feed.js'
import { overview, graph, timeline, boardHeader } from './views.js'

const playbook = $('#playbook'),
  session = $('#session'),
  search = $('input'),
  participant = $('#participant'),
  postKind = $('#kind'),
  category = $('#category')
const tabs = [...document.querySelectorAll('nav button')]
const content = $('#content'),
  board = $('#board'),
  live = $('#live')
let catalog = [],
  runs = [],
  selected,
  detail,
  posts = [],
  page = 0,
  mode = 0,
  revision = 0,
  initialized = false,
  stamp
const key = (r) => JSON.stringify([r.session, r.activationId])
const rows = () => catalog.flatMap((c) => c.runs)
const byTime = (a, b) => b.updated.localeCompare(a.updated)
const total = (field) => runs.reduce((n, r) => n + r[field], 0)
async function get(path) {
  const response = await fetch(path)
  if (!response.ok) throw new Error('Unable to read ' + path)
  return response.json()
}
function scope() {
  const cutoff = Date.now() - Number($('#range').value) * 86400000
  return rows()
    .filter(
      (r) =>
        (!playbook.value || r.playbook === playbook.value) &&
        (!session.value || r.session === session.value) &&
        (!$('#status').value || r.status === $('#status').value) &&
        ($('#range').value === '0' || Date.parse(r.updated) >= cutoff),
    )
    .sort(byTime)
}
let pending
function go(tab, run = selected, filter = '', filters) {
  pending = filters
  page = tab
  selected = run
  mode = 0
  search.value = filter
  participant.value = category.value = ''
  postKind.value = filters?.kind ?? ''
  $('#download').disabled = true
  void refresh(true)
}
function openBoard(r, id, publisher, topic, kind) {
  go(3, r, id, { participant: publisher, category: topic, kind })
}
function openTime(r, id, person) {
  go(2, r, id, { participant: person })
}
function listing() {
  metrics(
    ['Playbooks', unique(runs.map((r) => r.playbook)).length, 'Within selection'],
    ['Activations', runs.length, unique(runs.map((r) => r.session)).length + ' Codex sessions'],
    ['Dispatches', total('dispatches'), 'Member batches'],
    ['Board posts', total('posts'), 'Across selected activations'],
  )
  if (page === 3) return
  const list = runs.map((r) => [
    button(r.playbook ?? 'Unknown', () => go(0, r), 'link playbook'),
    el('code', '', short(r.activationId)),
    el('code', '', short(r.session)),
    el('span', r.status === 'Closed' ? 'badge quiet' : 'badge', r.status),
    r.members,
    r.declared,
    r.dispatches,
    button(String(r.posts), () => go(3, r), 'count'),
    date(r.updated),
  ])
  const box = panel(
    'Activations',
    list.length
      ? table(
          [
            'Playbook',
            'Activation',
            'Session',
            'Status',
            'Members',
            'Declared roles',
            'Batches',
            'Posts',
            'Last event',
          ],
          list,
        )
      : el(
          'p',
          'muted',
          catalog.length
            ? 'No matching activations. Try changing the filters.'
            : 'Activate a Playbook in Codex to start recording.',
        ),
  )
  box.querySelectorAll('tbody tr').forEach((tr, i) => {
    tr.children[1].title = runs[i].activationId
    tr.children[2].title = runs[i].session
    tr.onclick = (e) => {
      if (!e.target.closest('button')) go(0, runs[i])
    }
  })
}
function controls(modes, people, kinds, kindLabel, peopleLabel = 'All participants') {
  if (typeof kinds === 'function') kinds = kinds(mode)
  const switches = $('#modes')
  switches.hidden = !modes.length
  switches.replaceChildren(
    ...modes.map((label, i) => {
      const b = button(
        label,
        () => {
          mode = i
          category.value = ''
          render()
        },
        '',
      )
      b.setAttribute('aria-pressed', String(i === mode))
      return b
    }),
  )
  for (const [node, items, label] of [
    [participant, people, peopleLabel],
    [category, kinds, kindLabel],
  ]) {
    node.hidden = !items.length
    options(
      node,
      [
        ['', label],
        ...unique(items)
          .sort()
          .map((s) => [s, s]),
      ],
      pending?.[node.id] ?? node.value,
    )
  }
  pending = undefined
  const query = search.value.trim().toLowerCase()
  return {
    mode,
    person: participant.value,
    kind: category.value,
    match: (value) => !query || JSON.stringify(value).toLowerCase().includes(query),
  }
}
function render() {
  const expanded = new Set([...content.querySelectorAll('details[open]')].map((n) => n.dataset.id))
  content.replaceChildren()
  const title = $('#title')
  title.replaceChildren()
  if (selected) {
    title.append(
      button('← Activations', () => go(0, null), 'back'),
      el('h1', '', selected.playbook ?? 'Unknown'),
      el('span', 'badge', selected.status),
      small(
        'Session ' +
          short(selected.session) +
          ' · Activation ' +
          short(selected.activationId) +
          ' · ' +
          date(selected.started),
      ),
    )
    const r = detail.run
    metrics(
      ['Dispatches', r.dispatches, (r.bySource.subscription ?? 0) + ' subscription-only'],
      ['Board posts', r.posts, unique(posts.map((p) => p.topic)).length + ' topics'],
      [
        'Questions',
        detail.events.filter((e) => e.type === 'question.raised').length,
        r.openQuestions + ' unanswered',
      ],
      ['Paused chains', r.loops.length, r.queued + ' queued inputs across all members'],
    )
  } else {
    title.append(
      el('h1', '', playbook.value || 'All Playbooks'),
      small('Last event · ' + (runs.length ? date(runs[0].updated) : '—')),
    )
    listing()
  }
  tabs.forEach((b, i) => {
    b.hidden = !selected && (i === 1 || i === 2)
    b.setAttribute('aria-current', String(i === page))
  })
  $('#metrics').hidden = page !== 0
  board.hidden = page !== 3
  board.replaceChildren()
  $('#tools').hidden = page === 0
  postKind.hidden = $('#download').hidden = page !== 3
  search.placeholder = page === 3 ? 'Search messages, topics or IDs…' : 'Filter by role, topic or ID…'
  const ctx = { ...detail, controls, posts, openTime, openBoard }
  if (page === 0 && selected) overview(ctx)
  if (page === 1) graph(ctx)
  if (page === 2) timeline(ctx)
  if (page === 3) {
    boardHeader(ctx, runs.length)
    feed(ctx)
  }
  for (const n of content.querySelectorAll('details')) if (expanded.has(n.dataset.id)) n.open = true
}
const cache = new Map()
async function combined() {
  const wanted = new Set(runs.map(key))
  const result = []
  for (const row of catalog) {
    if (!row.runs.some((r) => wanted.has(key(r)) && r.posts)) continue
    let cached = cache.get(row.session)
    if (cached?.updated !== row.updated) {
      cached = { updated: row.updated, posts: await get('posts/' + row.session) }
      cache.set(row.session, cached)
    }
    for (const post of cached.posts) if (wanted.has(key(post))) result.push(post)
  }
  return result.sort((a, b) => a.time.localeCompare(b.time))
}
let loading = false
async function refresh(navigate = false) {
  if (loading && !navigate) return
  loading = true
  const id = ++revision
  try {
    const data = await get('sessions')
    if (id !== revision) return
    const version = JSON.stringify(data.sessions.map((s) => [s.session, s.updated, s.unavailable]))
    if (!navigate && stamp === version && scope().length === runs.length) return
    catalog = data.sessions
    const allPlaybooks = unique(
      rows()
        .map((r) => r.playbook)
        .filter(Boolean),
    ).sort()
    if (playbook.value && !allPlaybooks.includes(playbook.value)) allPlaybooks.push(playbook.value)
    options(playbook, [['', 'All Playbooks'], ...allPlaybooks.map((t) => [t, t])], playbook.value)
    const sessions = catalog.filter(
      (s) => !playbook.value || s.runs.some((r) => r.playbook === playbook.value),
    )
    // Never broaden an explicit filter when a recording disappears on refresh.
    const selectedSession = initialized ? session.value : data.selected
    const sessionIds = sessions.map((s) => s.session)
    if (selectedSession && !sessionIds.includes(selectedSession)) sessionIds.push(selectedSession)
    options(session, [['', 'All sessions'], ...sessionIds.map((id) => [id, id])], selectedSession)
    for (const k of cache.keys()) if (!catalog.some((s) => s.session === k)) cache.delete(k)
    runs = scope()
    if (!initialized && data.selected) selected = runs[0]
    initialized = true
    const current = selected && runs.find((r) => key(r) === key(selected))
    let next,
      entries = []
    if (selected && !current) page = 0
    if (current) {
      const snapshot = await get('events/' + current.session)
      if (id !== revision) return
      const run = snapshot.runs.find((r) => r.activationId === current.activationId)
      if (!run) throw new Error('Activation unavailable')
      const events = snapshot.events.filter((e) => e.activationId === run.activationId)
      next = { run: { ...run, session: current.session }, events }
      entries = boardPosts(current.session, events, [run])
    } else if (page === 3) entries = await combined()
    if (id !== revision) return
    selected = current
    detail = next
    posts = entries
    const skipped = catalog.reduce((n, s) => n + (s.skipped ?? 0), 0)
    const missing = catalog.filter((s) => s.unavailable).length
    $('#notice').textContent = [
      skipped ? 'Skipped ' + skipped + ' malformed records.' : '',
      missing ? missing + ' unavailable sessions.' : '',
    ]
      .join(' ')
      .trim()
    const anchor =
      !navigate &&
      [...content.querySelectorAll('article')].find((n) => n.getBoundingClientRect().bottom > 0)
    const top = anchor && anchor.getBoundingClientRect().top
    render()
    if (navigate) window.scrollTo(0, 0)
    else if (anchor) {
      const replacement = [...content.querySelectorAll('article')].find(
        (n) => n.dataset.id === anchor.dataset.id,
      )
      if (replacement) window.scrollBy(0, replacement.getBoundingClientRect().top - top)
    }
    stamp = version
  } catch (e) {
    if (id === revision) {
      stamp = undefined
      $('#notice').textContent = String(e)
      if (navigate) {
        board.replaceChildren()
        content.replaceChildren()
      }
    }
  } finally {
    if (id === revision) loading = false
  }
}
tabs.forEach((b, i) => (b.onclick = () => go(i)))
for (const picker of document.querySelectorAll('.pick select'))
  picker.onchange = () => {
    if (picker === playbook) session.value = ''
    go(page === 3 ? 3 : 0, null)
  }
search.oninput =
  participant.onchange =
  postKind.onchange =
  category.onchange =
    () => {
      if (!loading) render()
      else refresh(true)
    }
live.onclick = () => {
  const enable = live.getAttribute('aria-pressed') !== 'true'
  live.setAttribute('aria-pressed', String(enable))
  if (enable) refresh()
}
await refresh()
setInterval(() => {
  if (!document.hidden && live.getAttribute('aria-pressed') === 'true') refresh()
}, 2000)
