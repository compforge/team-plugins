import {
  $,
  button,
  el,
  small,
  short,
  date,
  clock,
  role,
  table,
  panel,
  detail,
  json,
  unique,
  duration,
} from './ui.js'

export function overview({ run: r, events, posts, openTime, openBoard }) {
  const rows = r.roles.map((p) => {
    const leader = p.id === 'leader'
    const batches = r.batches.filter((b) => b.role === p.id)
    const work = batches.filter((b) => b.workMs != null)
    const written = posts.filter((e) => e.role === p.id).length
    const label = button(p.id, () => openTime(r, '', p.id))
    label.title = p.session ?? 'No member session recorded'
    const state = leader
      ? 'Leader'
      : p.inFlight
        ? r.closed
          ? 'Unfinished'
          : 'In flight'
        : p.queued
          ? 'Queued'
          : p.dispatched
            ? 'Settled'
            : 'Unused'
    return [
      label,
      leader ? 'codex' : (p.backend ?? '—'),
      p.model ?? 'Default',
      p.dispatched,
      p.queued,
      p.failed,
      written ? button(String(written), () => openBoard(r, '', p.id), 'count') : 0,
      posts.filter((e) => e.readers.includes(p.id)).length,
      work.length ? duration(work.reduce((a, b) => a + b.workMs, 0)) : '—',
      state,
    ]
  })
  panel(
    'Participants',
    table(
      [
        'Role',
        'Harness',
        'Requested model',
        'Batches',
        'Queued',
        'Failed',
        'Posts',
        'Read',
        'Work',
        'State',
      ],
      rows,
    ),
    small(
      'Work sums recorded pickup-to-result durations. Read counts distinct posts returned, including lists and searches.',
    ),
  )
  const coord = r.coordination
  if (coord)
    panel(
      'Leader coordination',
      table(
        ['Inputs during work', 'Messages', 'Follow-ups', 'Interrupts'],
        [[coord.inputs, coord.messages, coord.followups, coord.interrupts]],
      ),
    )
  const count = posts.filter((e) => e.input !== undefined).length
  panel(
    'Observation coverage',
    table(
      ['Runtime', 'Codex hooks', 'Board content'],
      [
        [
          events.some((e) => e.type === 'team.activated') ? 'Recorded' : 'Incomplete history',
          coord ? 'Signals observed' : 'No signals · availability unknown',
          !posts.length ? 'No posts' : count + ' of ' + posts.length + ' recorded',
        ],
      ],
    ),
    small('Inputs may be unrelated to the Team. No close event leaves liveness unknown.'),
  )
  panel(
    'Dispatch sources',
    table(
      ['Assignments', 'Subscriptions', 'Answers', 'Mixed', 'Unknown'],
      [['assignment', 'subscription', 'answer', 'mixed', 'unknown'].map((k) => r.bySource[k] ?? 0)],
    ),
  )
  panel(
    'Batch timing',
    table(
      ['Batch', 'Member', 'Source', 'Queue', 'Pickup', 'Work', 'Outcome'],
      r.batches
        .slice()
        .reverse()
        .map((b) => [
          button(short(b.batchId), () => openTime(r, b.batchId)),
          role(b.role),
          b.source,
          duration(b.waitMs),
          duration(b.pickupMs),
          duration(b.workMs),
          b.outcome ?? (r.closed ? 'Unfinished' : 'Awaiting result'),
        ]),
    ),
  )
  panel(
    'Recording',
    json({
      team: r.team,
      session: r.session,
      activation: r.activationId,
      specHash: r.specHash,
      started: r.started,
      updated: r.updated,
      closed: r.closed,
    }),
    detail('roles', ['Role configuration'], json(r.roles)),
  )
}
function chart(height) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 900 ' + height)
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
function interactive(node, title, click) {
  const hint = document.createElementNS(node.namespaceURI, 'title')
  hint.textContent = title
  node.append(hint)
  node.setAttribute('tabindex', '0')
  node.setAttribute('role', 'button')
  node.setAttribute('aria-label', title)
  node.onclick = click
  node.onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      click()
    }
  }
}
function routes(r, events, posts, board) {
  const edges = new Map()
  function add(from, to, kind, info, topic) {
    const key = JSON.stringify([from, to, kind, topic])
    if (!edges.has(key)) edges.set(key, { from, to, kind, topic, traces: [] })
    edges.get(key).traces.push(info)
  }
  if (board) {
    for (const p of posts) {
      const ref = { postId: p.postId, time: p.time }
      add(p.role, p.topic, 'Published', ref)
      for (const reader of p.readers) add(p.topic, reader, 'Read', ref)
      for (const b of p.batches) add(p.topic, b.role, 'Dispatched', { ...ref, batchId: b.batchId })
    }
    for (const member of r.roles)
      for (const topic of member.subscribe) add(topic, member.id, 'Declared', { topic })
  } else {
    for (const b of r.batches)
      for (const t of b.triggers)
        add(t.by ?? 'leader', b.role, t.kind, { ...t, batchId: b.batchId, time: b.started }, t.topic)
    for (const e of events) {
      if (e.type === 'question.raised')
        add(e.role, 'leader', 'question', { time: e.time, questionId: e.questionId })
      if (e.type === 'leader.action')
        add('leader', e.role, e.action, { time: e.time, batchId: e.batchId, event: e.id })
      if (e.type === 'user.input') add('Human', 'leader', 'input', { time: e.time, event: e.id })
    }
  }
  return [...edges.values()]
}
function cut(id, n = 22) {
  return id.length > n ? id.slice(0, n - 1) + '…' : id
}
export function graph({ run: r, events, posts, controls, openTime, openBoard }) {
  const modes = ['Collaboration', 'Board graph']
  const all = modes.map((_, i) => routes(r, events, posts, i))
  const people = r.roles.map((p) => p.id)
  if (r.coordination?.inputs) people.push('Human')
  const { mode, person, kind, match } = controls(
    modes,
    people,
    (i) => all[i].map((x) => x.kind),
    'All relationships',
  )
  const edges = all[mode].filter(
    (x) => (!person || x.from === person || x.to === person) && (!kind || x.kind === kind) && match(x),
  )
  const box = panel(
    mode ? 'Board relationships' : 'Collaboration',
    small(
      mode
        ? 'Publishers → topics → participants. Dashed lines show declared subscriptions. Reads include lists and searches.'
        : 'Solid lines show runtime handoffs and questions. Dashed lines show native coordination or prompt submissions.',
    ),
  )
  if (!edges.length) {
    box.append(el('p', 'muted', 'No matching relationships.'))
    return
  }
  const left = unique(edges.filter((e) => !mode || e.kind === 'Published').map((e) => e.from))
  const right = unique(edges.filter((e) => !mode || e.kind !== 'Published').map((e) => e.to))
  const middle = unique(edges.map((e) => (e.kind === 'Published' ? e.to : e.from)))
  const columns = mode ? [left, middle, right] : [left, right]
  const height = Math.max(...columns.map((c) => c.length)) * 62 + 36
  const { svg, draw } = chart(height)
  const x = (i) => 8 + i * (mode ? 337 : 674)
  const y = (i, id) => 22 + ((columns[i].indexOf(id) + 0.5) * (height - 24)) / columns[i].length
  box.append(svg)
  const declarations = new Map()
  const offsets = new Map()
  for (const e of edges) {
    const i = mode && e.kind !== 'Published' ? 1 : 0
    const a = x(i) + 210,
      b = x(i + 1),
      start = y(i, e.from),
      end = y(i + 1, e.to)
    const pair = JSON.stringify([i, e.from, e.to])
    const n = offsets.get(pair) ?? 0
    offsets.set(pair, n + 1)
    const shift = Math.ceil(n / 2) * (n % 2 ? 1 : -1) * 15
    const dashed = ['message', 'followup', 'interrupt', 'input', 'Declared'].includes(e.kind)
    const path = draw('path', {
      d: `M${a} ${start} C${(a + b) / 2} ${start + shift} ${(a + b) / 2} ${end + shift} ${b} ${end}`,
      'stroke-width': Math.min(10, 2 + e.traces.length),
      class: dashed ? 'dashed' : '',
    })
    const row = detail(JSON.stringify([e.from, e.to, e.kind, e.topic]), [
      role(e.from),
      '→',
      role(e.to),
      e.kind,
      e.topic ?? '',
      small(String(e.traces.length)),
    ])
    if (e.kind === 'Declared' && !declarations.has(e.from)) declarations.set(e.from, row)
    for (const t of e.traces) {
      const links = el('div', 'row foot', small(t.time ? date(t.time) : 'Team definition'))
      const topic = t.topic ?? (mode ? (e.kind === 'Published' ? e.to : e.from) : null)
      if (t.postId || posts.some((p) => p.topic === topic))
        links.append(
          button(t.postId ? 'Post ' + short(t.postId) : topic, () =>
            openBoard(r, t.postId ?? '', undefined, t.postId ? undefined : topic),
          ),
        )
      const id = t.event ?? t.batchId ?? t.questionId
      if (id) links.append(button('Timeline →', () => openTime(r, id)))
      row.append(links)
    }
    interactive(path, e.from + ' → ' + e.to + ' · ' + e.kind, () => {
      row.open = !row.open
      row.scrollIntoView({ block: 'nearest' })
    })
    box.append(row)
  }
  columns.forEach((nodes, i) => {
    const topic = mode && i === 1
    draw(
      'text',
      { x: x(i) + 105, y: 17, 'text-anchor': 'middle', class: 'axis' },
      (mode ? ['Publisher', 'Topic', 'Participant'] : ['From', 'To'])[i],
    )
    for (const id of nodes) {
      const declaredOnly = topic && !posts.some((p) => p.topic === id)
      const rect = draw('rect', {
        x: x(i),
        y: y(i, id) - 19,
        width: 210,
        height: 38,
        rx: 8,
        class: declaredOnly ? 'declared-only' : topic ? 'topic-node' : '',
      })
      draw(
        'text',
        { x: x(i) + 105, y: y(i, id) + 5, 'text-anchor': 'middle', 'pointer-events': 'none' },
        cut(id, 24),
      )
      interactive(rect, declaredOnly ? id + ' · No recorded posts' : id, () => {
        if (!topic) return openTime(r, '', id)
        if (!declaredOnly) return openBoard(r, '', undefined, id)
        const row = declarations.get(id)
        row.open = true
        row.scrollIntoView({ block: 'nearest' })
      })
    }
  })
}
function actor(e) {
  if (e.type === 'user.input') return 'Human'
  if (e.type === 'leader.action' || e.type === 'question.answered') return 'leader'
  return e.role ?? 'team'
}
export function timeline({ run: r, events, controls, openTime, openBoard }) {
  const names = ['Human', 'leader', ...r.roles.map((p) => p.id).filter((id) => id !== 'leader')]
  const { person, kind, match } = controls(
    [],
    names,
    events.map((e) => e.type),
    'All event types',
  )
  const start = Date.parse(r.started),
    end = Date.parse(r.updated)
  const { svg, draw } = chart(names.length * 45 + 48)
  svg.classList.add('lanes')
  const scale = (t) => 155 + (725 * (Date.parse(t) - start)) / Math.max(end - start, 1)
  const y = (id) => 50 + names.indexOf(id) * 45
  draw('text', { x: 155, y: 18 }, clock(r.started))
  draw('text', { x: 880, y: 18, 'text-anchor': 'end' }, clock(r.updated))
  for (const name of names) {
    draw('text', { x: 6, y: y(name) + 5 }, cut(name, 18))
    draw('line', { x1: 155, x2: 880, y1: y(name), y2: y(name), stroke: '#dbe3de' })
  }
  const phases = [
    ['queue', 'Queue'],
    ['pickup', 'Pickup'],
    ['work', 'Work'],
    ['failed', 'Failed'],
    ['pending', 'Pending'],
    ['point', 'Event'],
  ]
  const legend = el('div', 'row legend', ...phases.map(([cls, label]) => el('span', cls, label)))
  panel(
    'Activity',
    legend,
    svg,
    small('Select a batch or marker to filter events. Durations end at the last observation.'),
  )
  for (const b of r.batches) {
    if (!names.includes(b.role)) continue
    const x = scale(b.started),
      stop = scale(b.finished ?? r.updated)
    const pickup = b.received ? scale(b.received) : stop
    const queued = x - (725 * (b.waitMs ?? 0)) / Math.max(end - start, 1)
    const spans = [
      [queued, x, 'queue'],
      [x, pickup, 'pickup'],
      [pickup, stop, b.outcome === 'completed' ? 'work' : (b.outcome ?? 'pending')],
    ]
    const bars = draw('g', {})
    for (const [a, z, cls] of spans) {
      if (z <= a) continue
      bars.append(
        draw('rect', {
          x: a,
          y: y(b.role) + (cls === 'queue' ? 11 : -9),
          width: Math.max(cls === 'work' || cls === 'failed' ? 3 : 0, z - a),
          height: cls === 'queue' ? 4 : 18,
          class: cls,
        }),
      )
    }
    // Short batches must remain selectable at the scale of a long activation.
    bars.append(
      draw('rect', {
        x,
        y: y(b.role) - 10,
        width: Math.max(5, stop - x),
        height: 20,
        class: 'hit',
      }),
    )
    interactive(
      bars,
      [
        b.role,
        short(b.batchId),
        b.source,
        'Queue ' + duration(b.waitMs),
        'Pickup ' + duration(b.pickupMs),
        'Work ' + duration(b.workMs),
        b.outcome ?? 'Pending',
      ].join(' · '),
      () => openTime(r, b.batchId),
    )
  }
  for (const e of events) {
    if (
      ![
        'user.input',
        'leader.action',
        'board.published',
        'question.raised',
        'question.answered',
        'member.failed',
      ].includes(e.type)
    )
      continue
    const name = actor(e)
    if (!names.includes(name)) continue
    const dot = draw('circle', {
      cx: scale(e.time),
      cy: y(name) - (name === 'leader' || name === 'Human' ? 0 : 11),
      r: 6,
      class: e.type === 'member.failed' ? 'error' : '',
    })
    interactive(dot, clock(e.time) + ' · ' + (e.action ?? e.topic ?? e.type), () => openTime(r, e.id))
  }
  const box = panel('Event timeline')
  const related = r.batches.find((b) => b.batchId === $('input').value)
  const references = new Set(related?.triggers.flatMap((t) => [t.postId, t.questionId]).filter(Boolean))
  const queue =
    events.find((e) => e.type === 'member.dispatched' && e.batchId === related?.batchId)?.queueIds ?? []
  const selected = events.filter(
    (e) =>
      (!person || actor(e) === person || e.role === person) &&
      (!kind || e.type === kind) &&
      (match(e) ||
        references.has(e.postId) ||
        references.has(e.questionId) ||
        queue.includes(e.queueId)),
  )
  if (!selected.length) box.append(small('No matching events.'))
  for (const e of selected) {
    const ids = e.postIds ?? [e.postId ?? e.trigger?.postId].filter(Boolean)
    const label = e.action
      ? '→ ' + e.role + ' · ' + e.action
      : (e.topic ?? e.trigger?.topic ?? e.trigger?.kind ?? short(e.batchId) ?? e.reason ?? '')
    const row = detail(
      e.id,
      [el('time', '', clock(e.time)), role(actor(e)), e.type, small(label)],
      ...ids.map((id) => button('Board · ' + short(id), () => openBoard(r, id))),
      json(e),
    )
    if (selected.length === 1) row.open = true
    box.append(row)
  }
}
