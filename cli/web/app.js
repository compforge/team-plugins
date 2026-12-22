import { $, button, el, metrics, panel, small, short, date, table, unique, options } from './ui.js'
import { boardPosts } from './board.js'
import { current, history } from './feed.js'
import { overview, graph, timeline } from './views.js'

const playbook = $('#playbook'),
  session = $('#session'),
  search = $('input'),
  participant = $('#participant'),
  category = $('#category'),
  live = $('#live'),
  content = $('#content')
let boards = [],
  runs = [],
  harness,
  selected,
  detail,
  page = 'Boards',
  mode = 0,
  pending,
  stamp,
  revision = 0,
  loading = false,
  initialized = false

async function get(path) {
  const response = await fetch(path)
  if (!response.ok) throw new Error('Unable to read ' + path)
  return response.json()
}

function go(tab, row, filter = '', filters) {
  page = tab
  selected = row
  mode = 0
  pending = filters
  search.value = filter
  for (const node of document.querySelectorAll('#tools select')) node.value = ''
  $('#download').disabled = true
  void refresh(true)
}
const sameBoard = (a, b) => a.session === b.session && a.playbook === b.playbook
const isBoard = () => page === 'Current' || page === 'History'
function openTime(r, id, person) {
  go('Timeline', r, id, { participant: person })
}
function openBoard(r, id, publisher, topic) {
  const board = boards.find((b) => sameBoard(b, r))
  if (board) go('Current', board, id, { participant: publisher, category: topic })
  else openTime(r, id || topic || '', publisher)
}
function openHistory(id, actor) {
  go('History', selected, id, { participant: actor })
}
function tabs(names) {
  $('nav').replaceChildren(
    ...names.map((name) => {
      const b = button(name, () => go(name, selected), '')
      b.setAttribute('aria-current', String(name === page))
      return b
    }),
  )
}
function activations(list) {
  const rows = list.map((r) => [
    button(r.playbook ?? 'Unknown', () => go('Overview', r), 'link playbook'),
    el('code', '', short(r.activationId)),
    el('code', '', short(r.session)),
    el('span', r.status === 'Closed' ? 'badge quiet' : 'badge', r.status),
    r.members,
    r.declared,
    r.dispatches,
    r.posts,
    date(r.updated),
  ])
  const box = panel(
    'Recorded activations · ' + rows.length,
    rows.length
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
          rows,
        )
      : small('No matching recordings. Boards are available even when observation is off.'),
  )
  box.querySelectorAll('tbody tr').forEach((tr, i) => {
    tr.children[1].title = list[i].activationId
    tr.children[2].title = list[i].session
    tr.onclick = (e) => {
      if (!e.target.closest('button')) go('Overview', list[i])
    }
  })
}
function listing() {
  const cutoff = Date.now() - Number($('#range').value) * 86400000
  const match = (r) =>
    (!playbook.value || r.playbook === playbook.value) &&
    (!session.value || r.session === session.value) &&
    ($('#range').value === '0' || Date.parse(r.updated) >= cutoff)
  if (page === 'Activations') {
    activations(runs.filter((r) => match(r) && (!$('#status').value || r.status === $('#status').value)))
    return
  }
  const items = boards.filter(match)
  const rows = items.map((b) => [
    button(b.playbook, () => openBoard(b), 'link playbook'),
    el('code', '', b.session),
    date(b.updated),
    button('History →', () => go('History', b)),
    button('Current →', () => openBoard(b)),
  ])
  const box = panel(
    'Boards · ' + items.length,
    rows.length
      ? table(['Playbook', 'Main Session', 'Last update', '', ''], rows)
      : small(
          boards.length
            ? 'No matching Boards.'
            : 'Activate a Playbook to start a Board. Open Activations for existing recordings.',
        ),
  )
  box.querySelectorAll('tbody tr').forEach((tr, i) => {
    tr.onclick = (e) => {
      if (!e.target.closest('button')) openBoard(items[i])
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
  $('#board').replaceChildren()
  const title = $('#title')
  title.replaceChildren()
  $('.pick').hidden = Boolean(selected)
  $('#status').parentElement.hidden = page !== 'Activations'
  $('#metrics').hidden = page !== 'Overview'
  $('#tools').hidden = !selected || page === 'Overview' || page === 'Recordings'
  $('#kind').hidden = $('#download').hidden = page !== 'Current'
  $('#zone').hidden = page !== 'History'
  search.placeholder =
    page === 'Current'
      ? 'Search messages, topics or IDs…'
      : page === 'History'
        ? 'Search operations or details…'
        : 'Filter by role, topic or ID…'
  const ctx = { ...detail, controls, openTime, openBoard, openHistory }
  if (!selected) {
    title.append(
      el('h1', '', page === 'Boards' ? 'Session Boards' : 'Activation diagnostics'),
      el('span', 'badge', harness),
      small(
        page === 'Boards'
          ? 'Select a Playbook and Main Session to open a Board.'
          : 'Select a recording to explore one activation.',
      ),
    )
    tabs(['Boards', 'Activations'])
    listing()
  } else if (isBoard() || page === 'Recordings') {
    const related = runs.filter((r) => sameBoard(r, selected))
    title.append(
      button('← Boards', () => go('Boards'), 'back'),
      el('h1', '', selected.playbook),
      el('span', 'badge', 'Board'),
      small(harness + ' · Main Session ' + selected.session),
    )
    tabs(['Current', 'History'])
    if (page === 'Recordings') title.append(small('Recordings'))
    else if (related.length) title.append(button('Recordings', () => go('Recordings', selected)))
    if (page === 'Current') current({ ...ctx, runs: related })
    if (page === 'History') history({ ...ctx, runs: related })
    if (page === 'Recordings') activations(related)
  } else {
    title.append(
      button('← Activations', () => go('Activations'), 'back'),
      el('h1', '', selected.playbook ?? 'Unknown'),
      el('span', 'badge', selected.status),
    )
    if (boards.some((b) => sameBoard(b, selected)))
      title.append(button('Open Board →', () => openBoard(selected)))
    title.append(
      small(
        'Session ' +
          short(selected.session) +
          ' · Activation ' +
          short(selected.activationId) +
          ' · ' +
          date(selected.started),
      ),
    )
    tabs(['Overview', 'Graph', 'Timeline'])
    const r = detail.run
    metrics(
      ['Dispatches', r.dispatches, (r.bySource.subscription ?? 0) + ' subscription-only'],
      ['Board posts', r.posts, unique(detail.posts.map((p) => p.topic)).length + ' topics'],
      [
        'Questions',
        detail.events.filter((e) => e.type === 'question.raised').length,
        r.openQuestions + ' unanswered',
      ],
      ['Paused chains', r.loops.length, r.queued + ' queued inputs across all members'],
    )
    if (page === 'Overview') overview(ctx)
    if (page === 'Graph') graph(ctx)
    if (page === 'Timeline') timeline(ctx)
  }
  for (const n of content.querySelectorAll('details')) if (expanded.has(n.dataset.id)) n.open = true
}

function updatePickers(initial) {
  const items = [...boards, ...runs]
  const names = unique(items.map((r) => r.playbook).filter(Boolean)).sort()
  if (playbook.value && !names.includes(playbook.value)) names.push(playbook.value)
  options(playbook, [['', 'All Playbooks'], ...names.map((t) => [t, t])], playbook.value)
  const ids = unique(
    items.filter((r) => !playbook.value || playbook.value === r.playbook).map((r) => r.session),
  )
  const choice = initialized ? session.value : initial
  if (choice && !ids.includes(choice)) ids.push(choice)
  options(session, [['', 'All sessions'], ...ids.map((id) => [id, id])], choice)
}

async function refresh(navigate = false) {
  if (loading && !navigate) return
  loading = true
  const id = ++revision
  try {
    const data = await get('sessions')
    if (id !== revision) return
    const catalog = data.sessions
    const version = JSON.stringify([
      data.boards,
      catalog.map((s) => [s.session, s.updated, s.unavailable]),
    ])
    if (!navigate && stamp === version && $('#range').value === '0') return
    harness = data.harness
    boards = data.boards
    runs = catalog.flatMap((c) => c.runs).sort((a, b) => b.updated.localeCompare(a.updated))
    updatePickers(data.selected)
    if (!initialized && data.selected) {
      selected = boards.find((b) => b.session === data.selected)
      if (selected) page = 'Current'
      else if (runs.some((r) => r.session === data.selected)) page = 'Activations'
    }
    initialized = true
    let next
    if (selected && (isBoard() || page === 'Recordings')) {
      selected = boards.find((b) => sameBoard(b, selected))
      if (!selected) page = 'Boards'
      else if (isBoard())
        next = {
          board: await get(
            'boards/' +
              encodeURIComponent(selected.session) +
              '/' +
              encodeURIComponent(selected.playbook),
          ),
        }
    } else if (selected) {
      selected = runs.find(
        (r) => r.session === selected.session && r.activationId === selected.activationId,
      )
      if (!selected) page = 'Activations'
      else {
        const snapshot = await get('events/' + selected.session)
        if (id !== revision) return
        const run = snapshot.runs.find((r) => r.activationId === selected.activationId)
        if (!run) throw new Error('Activation unavailable')
        const events = snapshot.events.filter((e) => e.activationId === run.activationId)
        next = {
          run: { ...run, session: selected.session },
          events,
          posts: boardPosts(selected.session, events, [run]),
        }
      }
    }
    if (id !== revision) return
    detail = next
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
        for (const node of [$('#board'), content, $('#title'), $('nav'), $('#metrics')])
          node.replaceChildren()
        $('#tools').hidden = true
      }
    }
  } finally {
    if (id === revision) loading = false
  }
}

for (const picker of document.querySelectorAll('.pick select'))
  picker.onchange = () => {
    if (picker === playbook) session.value = ''
    go(page)
  }
search.oninput =
  participant.onchange =
  $('#kind').onchange =
  $('#zone').onchange =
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
