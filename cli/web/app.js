const $ = (s) => document.querySelector(s)
const session = $('#session'),
  activation = $('#run'),
  search = $('input'),
  content = $('#content')
const tabs = [...document.querySelectorAll('nav button')]
const short = (id) => id?.slice(0, 8)
const clock = (t) => new Date(t).toLocaleTimeString('en-GB')
const duration = (ms) =>
  ms == null
    ? '—'
    : ms < 1000
      ? ms + ' ms'
      : ms < 60000
        ? (ms / 1000).toFixed(1) + ' s'
        : Math.floor(ms / 60000) + 'm ' + Math.floor((ms / 1000) % 60) + 's'
const unique = (arr) => [...new Set(arr)]
const match = (data) => JSON.stringify(data).toLowerCase().includes(search.value.trim().toLowerCase())
let snapshot,
  run,
  events,
  posts,
  tab = 0,
  version,
  refreshId = 0

function el(tag, cls, ...children) {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  node.append(...children)
  return node
}
const small = (text) => el('small', '', text)
const role = (name) => el('span', 'role', name)
const json = (value) => el('pre', '', JSON.stringify(value, null, 2))
function panel(title, ...children) {
  const box = el('div', 'panel', el('h2', '', title), ...children)
  content.append(box)
  return box
}
function detail(id, labels, ...children) {
  const node = el('details', '', el('summary', 'row', ...labels), ...children)
  node.dataset.id = id
  return node
}
function table(headers, rows) {
  const tr = (tag, row) => el('tr', '', ...row.map((cell) => el(tag, '', cell)))
  return el(
    'table',
    '',
    el('thead', '', tr('th', headers)),
    el('tbody', '', ...rows.map((row) => tr('td', row))),
  )
}
function overview() {
  const rows = run.roles
    .filter((r) => r.id !== 'leader')
    .map((r) => {
      const state = run.closed
        ? 'Closed'
        : r.inFlight
          ? 'In flight'
          : r.queued
            ? 'Queued'
            : r.dispatched
              ? 'Settled'
              : 'Unused'
      const name = role(r.id)
      name.title = r.session ?? 'No session recorded'
      return [name, r.backend ?? '—', r.model ?? 'Default', r.dispatched, r.queued, r.failed, state]
    })
  panel(
    'Member activity',
    table(['Role', 'Backend', 'Requested model', 'Batches', 'Queued', 'Failed', 'Last state'], rows),
  )
  panel(
    'Dispatch sources',
    table(
      ['Assignments', 'Subscriptions', 'Answers', 'Mixed', 'Unknown'],
      [['assignment', 'subscription', 'answer', 'mixed', 'unknown'].map((k) => run.bySource[k] ?? 0)],
    ),
  )
  if (run.coordination) {
    const { inputs, messages, followups, interrupts } = run.coordination
    panel(
      'Leader coordination',
      table(
        ['Inputs during work', 'Messages', 'Follow-ups', 'Interrupts'],
        [[inputs, messages, followups, interrupts]],
      ),
    )
  }
  const jobs = run.batches
    .slice()
    .reverse()
    .map((b) => {
      const result = b.outcome ?? (run.closed ? 'Unfinished' : 'Awaiting result')
      return [
        el('code', '', short(b.batchId)),
        role(b.role),
        b.source,
        duration(b.waitMs),
        duration(b.pickupMs),
        duration(b.workMs),
        result,
      ]
    })
  panel('Batch timing', table(['ID', 'Member', 'Source', 'Queue', 'Pickup', 'Work', 'Outcome'], jobs))
  panel(
    'Team definition',
    small('Configuration fingerprint · ' + (run.specHash ?? 'Unavailable')),
    json(run.roles),
  )
}

function chart(height) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 840 ' + height)
  svg.classList.add('flow')
  function draw(tag, attrs, text) {
    const n = document.createElementNS(svg.namespaceURI, tag)
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v))
    if (text) n.textContent = text
    svg.append(n)
    return n
  }
  return { svg, draw }
}
function graph() {
  const edges = new Map()
  for (const b of run.batches)
    for (const trigger of b.triggers) {
      const from = trigger.by ?? 'leader',
        label = trigger.topic ?? trigger.kind
      const key = [from, b.role, label].join('/')
      if (!edges.has(key)) edges.set(key, { from, to: b.role, label, traces: [] })
      edges.get(key).traces.push({ trigger, batchId: b.batchId, time: b.started })
    }
  const list = [...edges.values()].filter(
    (edge) =>
      match(edge) ||
      edge.traces.some((t) => posts.some((p) => p.postId === t.trigger.postId && match(p))),
  )
  const box = panel(
    'Handoffs',
    small('Each line counts triggers in dispatched batches. Expand a route for the original IDs.'),
  )
  if (!list.length) {
    box.append(el('p', 'muted', 'No matching handoffs.'))
    return
  }
  const send = unique(list.map((x) => x.from)),
    receive = unique(list.map((x) => x.to))
  const height = Math.max(send.length, receive.length) * 62 + 20
  const { svg, draw } = chart(height)
  const y = (names, id) => 10 + ((names.indexOf(id) + 0.5) * (height - 20)) / names.length
  const routes = []
  for (const edge of list) {
    const a = y(send, edge.from),
      b = y(receive, edge.to)
    const route = draw('path', {
      d: 'M195 ' + a + ' C410 ' + a + ' 430 ' + b + ' 645 ' + b,
      'stroke-width': Math.min(18, 1 + edge.traces.length * 2),
    })
    routes.push(route)
  }
  for (const [names, x] of [
    [send, 5],
    [receive, 645],
  ])
    for (const id of names) {
      draw('rect', { x, y: y(names, id) - 20, width: 190, height: 40, rx: 9 })
      draw(
        'text',
        { x: x + 95, y: y(names, id) + 5, 'text-anchor': 'middle' },
        id.length > 22 ? id.slice(0, 20) + '…' : id,
      )
    }
  box.append(svg)
  list.forEach((edge, i) => {
    const row = detail(
      [edge.from, edge.to, edge.label].join('/'),
      [role(edge.from), '→', role(edge.to), edge.label, small(edge.traces.length + ' triggers')],
      json(
        edge.traces.map((item) => ({
          ...item,
          post: posts.find((p) => p.postId === item.trigger.postId),
        })),
      ),
    )
    routes[i].onclick = () => {
      row.open = !row.open
      row.scrollIntoView({ block: 'nearest' })
    }
    box.append(row)
  })
}

function timeline() {
  const start = Date.parse(run.started)
  const end = Date.parse(run.updated)
  if (run.batches.length && end > start) {
    const names = unique(run.batches.map((b) => b.role))
    const { svg, draw } = chart(names.length * 42 + 40)
    svg.classList.add('lanes')
    const scale = (ms) => 160 + (660 * (ms - start)) / (end - start)
    draw('text', { x: 160, y: 16 }, clock(run.started))
    draw('text', { x: 820, y: 16, 'text-anchor': 'end' }, clock(run.updated))
    for (const [i, id] of names.entries()) {
      const y = 48 + i * 42
      draw('text', { x: 0, y: y + 4 }, id.length > 18 ? id.slice(0, 18) + '…' : id)
      draw('line', { x1: 160, x2: 820, y1: y, y2: y, stroke: '#dbe3de' })
    }
    for (const b of run.batches) {
      const x = scale(Date.parse(b.started))
      const width = Math.max(4, scale(Date.parse(b.finished ?? run.updated)) - x)
      const bar = draw('rect', {
        x,
        y: 37 + names.indexOf(b.role) * 42,
        width,
        height: 22,
        rx: 4,
        class: b.outcome ?? 'pending',
      })
      const hint = document.createElementNS(svg.namespaceURI, 'title')
      hint.textContent = b.role + ' · ' + short(b.batchId) + ' · ' + b.source
      bar.append(hint)
      bar.onclick = () => {
        search.value = b.batchId
        render()
      }
    }
    panel(
      'Member activity',
      small('Select a batch to filter events. Bars span dispatch to result or the last observation.'),
      svg,
    )
  }
  const box = panel('Event timeline')
  const related = run.batches.find((b) => b.batchId === search.value)
  const queueIds =
    related &&
    events.find((e) => e.type === 'member.dispatched' && e.batchId === related.batchId)?.queueIds
  const selected = events.filter(
    (e) =>
      match(e) ||
      queueIds?.includes(e.queueId) ||
      related?.triggers.some((t) => t.postId && t.postId === e.postId),
  )
  if (!selected.length) box.append(small('No matching events.'))
  for (const e of selected) {
    const label =
      e.action ?? e.topic ?? e.trigger?.topic ?? e.trigger?.kind ?? short(e.batchId) ?? e.reason ?? ''
    box.append(
      detail(
        e.id,
        [
          el('time', '', clock(e.time)),
          role(e.type === 'user.input' ? 'user' : (e.role ?? 'team')),
          e.type,
          small(label),
        ],
        json(e),
      ),
    )
  }
}
function board() {
  const box = panel(
    'Board posts',
    small('Readers include members who received a post through a list or search.'),
  )
  const readers = new Map(),
    batches = new Map()
  for (const e of events)
    if (e.type === 'board.read')
      for (const id of e.postIds) {
        if (!readers.has(id)) readers.set(id, new Set())
        readers.get(id).add(e.role)
      }
  for (const b of run.batches)
    for (const t of b.triggers)
      if (t.postId)
        batches.set(t.postId, [...(batches.get(t.postId) ?? []), b.role + ' · ' + short(b.batchId)])
  const selected = posts.filter(match)
  if (!selected.length) box.append(el('p', 'muted', 'No matching posts.'))
  for (const e of selected) {
    const task = typeof e.input?.task === 'string' ? e.input.task : ''
    const info = [
      ['Post', e.postId],
      ['Subscribers', e.subscribers.join(', ')],
      ['Readers', [...(readers.get(e.postId) ?? [])].join(', ')],
      ['Triggered batches', batches.get(e.postId)?.join(', ')],
    ]
    box.append(
      detail(
        e.id,
        [el('time', '', clock(e.time)), role(e.role), e.topic, small(task + ' · ' + short(e.postId))],
        ...info.map(([k, v]) => el('p', 'muted', k + ' · ' + (v || '—'))),
        json(e.input ?? 'Content omitted'),
      ),
    )
  }
}
function render() {
  if (!run) return
  const expanded = new Set([...content.querySelectorAll('details[open]')].map((n) => n.dataset.id))
  tabs.forEach((btn, i) => btn.setAttribute('aria-current', String(i === tab)))
  $('#tools').hidden = tab === 0
  content.replaceChildren()
  if (run.paused)
    content.append(
      el('p', 'warning', 'Dispatch budget exhausted. Last observed queue size · ' + run.queued),
    )
  ;[overview, graph, timeline, board][tab]()
  for (const n of content.querySelectorAll('details')) n.open = expanded.has(n.dataset.id)
}
function show() {
  run = snapshot?.runs.find((x) => x.activationId === activation.value)
  $('#view').hidden = !run
  if (!run) return
  events = snapshot.events.filter((e) => e.activationId === run.activationId)
  posts = events.filter((e) => e.type === 'board.published')
  const state = run.closed ? 'Closed · ' + run.closed : run.paused ? 'Paused' : 'No close recorded'
  $('#title').replaceChildren(
    el('h1', '', run.team ?? 'Incomplete history'),
    el('span', 'badge', state),
    small('Last event · ' + new Date(run.updated).toLocaleString()),
  )
  const metric = (label, value, hint) =>
    el('div', 'card', small(label), el('strong', '', String(value)), el('p', '', hint))
  $('#metrics').replaceChildren(
    metric('Dispatches', run.dispatches, (run.bySource.subscription ?? 0) + ' subscription-only'),
    metric('Board posts', run.posts, unique(posts.map((p) => p.topic)).length + ' topics'),
    metric(
      'Questions',
      events.filter((e) => e.type === 'question.raised').length,
      run.openQuestions + ' unanswered',
    ),
    metric('Budget left', run.remaining ?? '—', 'of ' + (run.budget ?? '—') + ' dispatches'),
  )
  render()
}
async function get(path) {
  const r = await fetch(path)
  if (!r.ok) throw new Error('Failed to read ' + path)
  return r.json()
}
function options(node, items, value) {
  if (JSON.stringify([...node.options].map((o) => [o.value, o.text])) !== JSON.stringify(items))
    node.replaceChildren(...items.map(([id, label]) => new Option(label, id)))
  if (items.some(([id]) => id === value)) node.value = value
}
async function refresh() {
  const id = ++refreshId
  try {
    const catalog = await get('sessions')
    if (id !== refreshId) return
    options(
      session,
      catalog.sessions.map((r) => [r.session, r.session]),
      session.value || catalog.selected,
    )
    if (!session.value) {
      version = undefined
      activation.replaceChildren()
      $('#view').hidden = true
      $('#notice').textContent = 'No recordings yet. Activate a Team in Codex to start observing.'
      return
    }
    const stamp = session.value + '@' + catalog.sessions.find((r) => r.session === session.value).updated
    if (stamp === version) return
    const data = await get('events/' + session.value)
    if (id !== refreshId) return
    snapshot = data
    options(
      activation,
      data.runs
        .slice()
        .reverse()
        .map((r) => [
          r.activationId,
          (r.team ?? 'Unknown') +
            ' · ' +
            new Date(r.started).toLocaleString() +
            ' · ' +
            short(r.activationId),
        ]),
      activation.value,
    )
    $('#notice').textContent = data.skipped ? 'Skipped ' + data.skipped + ' malformed records.' : ''
    show()
    version = stamp
  } catch (error) {
    if (id === refreshId) {
      version = undefined
      $('#notice').textContent = String(error)
    }
  }
}
tabs.forEach(
  (b, i) =>
    (b.onclick = () => {
      tab = i
      search.value = ''
      render()
    }),
)
search.oninput = render
activation.onchange = () => {
  search.value = ''
  show()
}
session.onchange = () => {
  search.value = ''
  $('#view').hidden = true
  version = undefined
  refresh()
}
const live = $('#live')
live.onclick = () => {
  live.setAttribute('aria-pressed', String(live.getAttribute('aria-pressed') !== 'true'))
  refresh()
}
await refresh()
setInterval(() => {
  if (!document.hidden && live.getAttribute('aria-pressed') === 'true') refresh()
}, 2000)
