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

function boardTime(value) {
  if (!value) return '—'
  const time = el('time', '', date(value))
  time.dateTime = time.title = value
  return time
}

// @spec Only a single activation owns a roster and goals. Message filters never alter either.
// @case id=goals-omitted,desc=`only metadata recorded`,expect=`show the creation time without goal text`
// @link docs/observation.md#reading-the-board
export function boardHeader({ run, openTime, openBoard }, count) {
  const box = $('#board')
  if (!run) {
    const scope = count + (count === 1 ? ' activation' : ' activations')
    box.append(
      el('h2', '', 'Messages · ' + scope),
      small('Open an activation to see its members and goals.'),
    )
    return
  }
  const members = el('section', 'panel', el('h2', '', 'Members'))
  members.append(
    run.roster.length
      ? table(
          [
            'Member',
            run.closed ? 'State at close' : 'State',
            'Joined / Last wake',
            'Active / Reminder',
            'Latest progress',
          ],
          run.roster.map((m) => [
            el(
              'div',
              '',
              button(m.id, () => openTime(run, '', m.id)),
              el('br', ''),
              small(m.role),
            ),
            m.state,
            el('div', '', boardTime(m.joinedAt), el('br', ''), small(boardTime(m.lastWakeAt))),
            el('div', '', boardTime(m.lastActiveAt), el('br', ''), small(boardTime(m.lastHeartbeatAt))),
            m.lastProgressAt
              ? el(
                  'div',
                  '',
                  boardTime(m.lastProgressAt),
                  el('br', ''),
                  button(cut(m.latestProgress ?? 'Content omitted', 30), () =>
                    openBoard(run, '', m.id, undefined, 'progress'),
                  ),
                )
              : '—',
          ]),
        )
      : small('No members recorded.'),
  )
  const goals = el('section', 'panel', el('h2', '', 'Goals'))
  if (!run.goals.length) goals.append(small('No open goals recorded.'))
  else
    goals.append(
      el(
        'ol',
        '',
        ...run.goals.map((goal) =>
          el('li', '', el('small', '', boardTime(goal.createdAt)), ' ', goal.text ?? 'Content omitted'),
        ),
      ),
    )
  box.append(el('div', 'zones', members, goals), el('h2', '', 'Messages'))
}

// Historical activations used the role name as the Leader's address.
function mainId(run) {
  return run.roles[0]?.id === 'leader' ? 'leader' : 'main'
}

export function overview({ run: r, events, posts, openTime, openBoard }) {
  const rows = r.roles.map((p) => {
    const leader = p.id === mainId(r)
    const batches = r.batches.filter((b) => b.role === p.id)
    const work = batches.filter((b) => b.workMs != null)
    const written = posts.filter((e) => e.role === p.id).length
    const label = button(p.id, () => openTime(r, '', p.id))
    label.title = p.session ?? 'No member session recorded'
    const state = p.inFlight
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
      leader ? 'Leader' : (p.fault ?? state),
    ]
  })
  panel(
    'Participants',
    table(
      [
        'Member',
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
  if (r.loops.length)
    panel(
      'Paused chains',
      table(
        ['From', 'Topic', 'To', 'Repetitions', 'Depth', 'Post', 'Loop'],
        r.loops.map((loop) => [
          role(loop.from),
          loop.topic,
          role(loop.to),
          loop.repetitions,
          loop.depth,
          button(short(loop.postId), () => openBoard(r, loop.postId)),
          button(short(loop.id), () => openTime(r, loop.id)),
        ]),
      ),
    )
  const coord = r.coordination
  if (coord)
    panel(
      'Leader coordination',
      table(
        ['Human inputs', 'Messages', 'Follow-ups', 'Interrupts'],
        [
          [
            coord.inputs ? button(String(coord.inputs), () => openTime(r, '', 'Human')) : 0,
            coord.messages,
            coord.followups,
            coord.interrupts,
          ],
        ],
      ),
    )
  const count = posts.filter((e) => e.input !== undefined).length
  panel(
    'Observation coverage',
    table(
      ['Runtime', 'Codex hooks', 'Board content'],
      [
        [
          events.some((e) => e.type === 'playbook.activated') ? 'Recorded' : 'Incomplete history',
          coord ? 'Signals observed' : 'No signals · availability unknown',
          !posts.length ? 'No posts' : count + ' of ' + posts.length + ' recorded',
        ],
      ],
    ),
    small('Inputs may be unrelated to the current goal. No close event leaves liveness unknown.'),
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
          b.fault ?? b.outcome ?? (r.closed ? 'Unfinished' : 'Awaiting result'),
        ]),
    ),
  )
  panel(
    'Recording',
    json({
      playbook: r.playbook,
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
      for (const b of p.batches)
        add(p.topic, b.role, b.steeredAt ? 'Steered' : 'Dispatched', {
          ...ref,
          time: b.steeredAt ?? ref.time,
          batchId: b.batchId,
        })
    }
    for (const member of r.roles)
      for (const topic of member.subscribe) add(topic, member.id, 'Declared', { topic })
  } else {
    const main = mainId(r)
    for (const b of r.batches)
      for (const t of b.triggers)
        add(
          t.by ?? main,
          b.role,
          t.steeredAt ? t.kind + ' (steered)' : t.kind,
          { ...t, batchId: b.batchId, time: t.steeredAt ?? b.started },
          t.topic,
        )
    for (const e of events) {
      if (e.type === 'question.raised')
        add(e.role, main, 'question', { time: e.time, questionId: e.questionId })
      if (e.type === 'leader.action')
        add(main, e.role, e.action, { time: e.time, batchId: e.batchId, event: e.id })
      if (e.type === 'user.input') add('Human', main, 'input', { time: e.time, event: e.id })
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
      const links = el('div', 'row foot', small(t.time ? date(t.time) : 'Playbook definition'))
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
function humanPreview(e) {
  if (typeof e.input !== 'string') return 'Text not recorded'
  const text = e.input.trim().replace(/\s+/g, ' ')
  return text.length > 96 ? text.slice(0, 96) + '…' : text || 'Empty input'
}

function actor(e, main) {
  if (e.type === 'user.input') return 'Human'
  if (
    ['leader.action', 'question.answered', 'main.cover', 'loop.resumed', 'loop.stopped'].includes(e.type)
  )
    return main
  return e.role ?? e.from ?? 'playbook'
}
// @spec An unfinished phase ends at the last observation, even after the process exits.
// @case id=unclaimed,desc=`failure before receipt`,expect=`only the pickup interval is drawn`
// @link docs/observation.md#reading-the-timeline
export function timing(b, updated) {
  const sent = Date.parse(b.started)
  const end = Math.max(sent, Date.parse(b.finished ?? updated))
  const received = b.received ? Math.min(end, Math.max(sent, Date.parse(b.received))) : end
  return {
    start: sent - (b.waitMs ?? 0),
    sent,
    received,
    end,
    queue: b.waitMs,
    pickup: received - sent,
    work: b.received ? end - received : undefined,
  }
}

function batchControls(run, batches, selected, openTime) {
  const picker = el('select', '')
  picker.setAttribute('aria-label', 'Focus batch')
  picker.add(new Option('All batches · ' + batches.length, ''))
  for (const { b } of batches) {
    picker.add(
      new Option(
        [clock(b.started), b.role, short(b.batchId), b.fault ?? b.outcome ?? 'Unfinished'].join(' · '),
        b.batchId,
      ),
    )
  }
  picker.value = selected?.b.batchId ?? ''
  picker.onchange = () => openTime(run, picker.value)
  const row = el('div', 'row timing', picker)
  if (selected) row.append(button('Show all', () => openTime(run, ''), 'secondary'))
  else row.append(el('strong', '', 'Longest'))
  for (const phase of ['queue', 'pickup', 'work']) {
    const max =
      selected ??
      batches.reduce(
        (best, item) => ((item[phase] ?? -1) > (best?.[phase] ?? -1) ? item : best),
        undefined,
      )
    const label = phase[0].toUpperCase() + phase.slice(1) + ' · ' + duration(max?.[phase])
    if (selected || !max) row.append(el('span', phase, label))
    else {
      const focus = button(label, () => openTime(run, max.b.batchId), 'secondary ' + phase)
      focus.title = max.b.role + ' · ' + short(max.b.batchId)
      focus.setAttribute('aria-label', 'Longest ' + label + ' · ' + focus.title)
      row.append(focus)
    }
  }
  return row
}

export function timeline({ run: r, events, controls, openTime, openBoard }) {
  const main = mainId(r)
  const names = unique(['Human', main, ...r.roles.map((p) => p.id)])
  const { person, kind, match } = controls(
    [],
    names,
    events.map((e) => e.type),
    'All event types',
  )
  const batches = r.batches.map((b) => ({ b, ...timing(b, r.updated) }))
  const focus = batches.find(({ b }) => b.batchId === $('input').value)
  const start = focus?.start ?? Date.parse(r.started)
  const end = focus?.end ?? Date.parse(r.updated)
  const tick = (t) =>
    clock(t) + (end - start < 10000 ? '.' + String(new Date(t).getMilliseconds()).padStart(3, '0') : '')
  const { svg, draw } = chart(names.length * 45 + 48)
  svg.classList.add('lanes')
  const scale = (t) => 155 + 725 * Math.min(1, Math.max(0, (t - start) / Math.max(end - start, 1)))
  const y = (id) => 50 + names.indexOf(id) * 45
  const divisions = end - start >= 4 ? 4 : 1
  for (let i = 0; i <= divisions; i++) {
    const time = start + ((end - start) * i) / divisions
    const x = scale(time)
    const anchor = i === 0 ? 'start' : i === divisions ? 'end' : 'middle'
    draw('text', { x, y: 18, 'text-anchor': anchor, class: 'axis' }, tick(time))
    draw('line', {
      x1: x,
      x2: x,
      y1: 30,
      y2: y(names.at(-1)) + 17,
      stroke: '#e7ebe9',
      'stroke-dasharray': '3 4',
    })
    if (end <= start) break
  }
  for (const name of names) {
    const label = draw('text', { x: 6, y: y(name) + 5 }, name.length > 18 ? short(name) : name)
    if (name.length > 18) {
      const title = document.createElementNS(svg.namespaceURI, 'title')
      title.textContent = name
      label.append(title)
    }
    draw('line', { x1: 155, x2: 880, y1: y(name), y2: y(name), stroke: '#dbe3de' })
  }
  const phases = [
    ['queue', 'Queue'],
    ['pickup', 'Pickup'],
    ['work', 'Work'],
    ['failed', 'Failed'],
    ['pending', 'Pending'],
    ['point', 'Event'],
    ['progress', 'Progress report'],
    ['heartbeat', 'Reminder'],
    ['loop', 'Loop guard'],
    ['recovered', 'Recovered'],
  ]
  const legend = el('div', 'row legend', ...phases.map(([cls, label]) => el('span', cls, label)))
  panel(
    'Activity',
    ...(batches.length ? [batchControls(r, batches, focus, openTime)] : []),
    legend,
    svg,
    small(
      'Select a batch to zoom or a marker to inspect events. Unfinished intervals stop at the last observation.',
    ),
  )
  for (const item of batches) {
    const { b } = item
    if (!names.includes(b.role) || (focus && item !== focus && (item.end <= start || item.start >= end)))
      continue
    const x = scale(item.sent),
      stop = scale(item.end),
      pickup = scale(item.received),
      queued = scale(item.start)
    const spans = [
      [queued, x, 'queue'],
      [x, pickup, 'pickup'],
      [pickup, stop, b.outcome === 'completed' ? 'work' : (b.outcome ?? 'pending')],
    ]
    const bars = draw('g', { class: focus === item ? 'focused' : '' })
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
        'Pickup ' + duration(item.pickup),
        'Work ' + duration(item.work),
        b.fault ?? b.outcome ?? 'Pending',
      ].join(' · '),
      () => openTime(r, b.batchId),
    )
  }
  const markers = new Map([
    ['user.input', 'point'],
    ['leader.action', 'point'],
    ['board.published', 'point'],
    ['question.raised', 'point'],
    ['question.answered', 'point'],
    ['member.steered', 'point'],
    ['member.failed', 'error'],
    ['member.heartbeat', 'heartbeat'],
    ['main.cover', 'point'],
    ['loop.warning', 'loop'],
    ['loop.paused', 'loop'],
    ['loop.resumed', 'loop'],
    ['loop.stopped', 'loop'],
    ['member.faulted', 'error'],
    ['member.recovered', 'recovered'],
  ])
  const faults = new Map(
    events.filter((e) => e.type === 'member.faulted' && e.batchId).map((e) => [e.batchId, e]),
  )
  for (const e of events) {
    const marker = e.kind === 'progress' ? 'progress' : markers.get(e.type)
    if (!marker || (e.type === 'member.failed' && faults.has(e.batchId))) continue
    const name = actor(e, main)
    const time = Date.parse(e.time)
    if (!names.includes(name) || time < start || time > end) continue
    const dot = draw('circle', {
      cx: scale(time),
      cy: y(name) - (name === main || name === 'Human' ? 0 : 11),
      r: 6,
      class: marker,
    })
    const title =
      e.type === 'user.input'
        ? humanPreview(e)
        : e.loopId
          ? e.type + ' · ' + e.topic
          : (e.action ?? e.topic ?? e.reason ?? e.type)
    interactive(dot, tick(time) + ' · ' + title, () => openTime(r, e.faultId ?? e.loopId ?? e.id))
  }
  const box = panel('Event timeline')
  const related = focus?.b
  const fault = faults.get(related?.batchId)
  const references = new Set(related?.triggers.flatMap((t) => [t.postId, t.questionId]).filter(Boolean))
  const queue = new Set(
    events.flatMap((e) => (related && e.batchId === related.batchId ? (e.queueIds ?? []) : [])),
  )
  const selected = events.filter(
    (e) =>
      (!person ||
        actor(e, main) === person ||
        e.role === person ||
        e.from === person ||
        e.to === person) &&
      (!kind || e.type === kind) &&
      (match(e) ||
        (fault && e.faultId === fault.faultId) ||
        references.has(e.postId) ||
        references.has(e.questionId) ||
        queue.has(e.queueId)),
  )
  if (!selected.length) box.append(small('No matching events.'))
  for (const e of selected) {
    const ids = e.postIds ?? [e.postId ?? e.trigger?.postId].filter(Boolean)
    const label =
      e.type === 'user.input'
        ? humanPreview(e)
        : e.loopId
          ? [e.from + ' → ' + e.to, e.topic, e.repetitions + ' repetitions', 'depth ' + e.depth].join(
              ' · ',
            )
          : e.type === 'main.cover'
            ? e.role
            : e.action
              ? '→ ' + e.role + ' · ' + e.action
              : (e.topic ?? e.trigger?.topic ?? e.trigger?.kind ?? e.reason ?? short(e.batchId) ?? '')
    const row = detail(
      e.id,
      [el('time', '', clock(e.time)), role(actor(e, main)), e.type, small(label)],
      ...ids.map((id) => button('Board · ' + short(id), () => openBoard(r, id))),
      e.type === 'user.input' && typeof e.input === 'string' ? el('pre', '', e.input) : json(e),
    )
    if (selected.length === 1) row.open = true
    box.append(row)
  }
}
