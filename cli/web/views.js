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
  metrics,
} from './ui.js'

export function overview({ groups, label, events, batches, delegation, openTime, openBoard, harness }) {
  const boards = groups.filter((g) => g.board)
  const loops = groups.flatMap((g) => (g.active?.loops ?? []).map((loop) => ({ g, loop })))
  const count = (type) => events.filter((e) => e.type === type).length
  const members = groups.reduce((n, g) => n + g.joined, 0)
  const goals = boards.flatMap((g) => g.board.goals.map((goal) => ({ g, goal })))
  const recorded = groups.some((g) => g.runs.length)
  metrics(
    ['Members', members, 'Joined across Playbooks'],
    ['Open goals', boards.length ? goals.length : '—', boards.length + ' saved Boards'],
    ['Messages', groups.reduce((n, g) => n + g.posts.length, 0), 'Progress and collaboration'],
    [
      'Dispatches',
      recorded ? batches.length : '—',
      recorded ? count('member.failed') + ' failed batches' : 'No runtime recording',
    ],
  )
  if (delegation.length) {
    const recordedPlaybooks = new Set(groups.filter((g) => g.runs.length).map((g) => g.playbook))
    const reasons = (r) =>
      r.covers.length
        ? detail(
            r.playbook + '/' + r.role,
            [r.covers.length + ' · ' + duration(r.coverMs)],
            ...r.covers.map((e) =>
              el(
                'div',
                'row',
                button(date(e.time), () => openTime(null, e.id)),
                small(duration(e.durationMs)),
                e.reason ?? 'Reason not recorded',
              ),
            ),
          )
        : '0'
    panel(
      'Delegation',
      table(
        ['Playbook', 'Role', 'Direct assignments', 'Subscription wakeups', 'Main coverage · duration'],
        delegation.map((r) => {
          const counts = recordedPlaybooks.has(r.playbook)
            ? [r.assignments, r.subscriptions]
            : ['—', '—']
          return [r.playbook, role(r.role), ...counts, reasons(r)]
        }),
      ),
      small(
        'Assignments and wakeups count recorded queue entries. Expand coverage for reasons and Timeline links.',
      ),
    )
  }
  if (boards.length)
    panel(
      'Open goals',
      ...(goals.length
        ? goals.map(({ g, goal }) =>
            el(
              'div',
              'row goal',
              button(g.playbook, () => openBoard(g)),
              el('span', '', goal.text),
              small(date(goal.createdAt)),
            ),
          )
        : [small('No open goals.')]),
    )
  const rows = groups.flatMap((g) =>
    g.roles.map((p) => {
      const leader = p.id === g.main
      const work = g.batches.filter((b) => b.role === p.id && b.workMs != null)
      const written = g.posts.filter((e) => e.role === p.id).length
      const name = button(label(g, p.id), () => openTime(g, '', p.id))
      name.title = p.session ?? 'No member session recorded'
      const active = g.active?.roles.find((m) => m.id === p.id)
      return [
        name,
        leader ? harness : (p.backend ?? '—'),
        p.model ?? 'Default',
        g.runs.length ? p.dispatched : '—',
        active?.queued ?? 0,
        g.runs.length ? p.failed : '—',
        written ? button(String(written), () => openBoard(g, '', p.id), 'count') : 0,
        g.posts.filter((e) => e.readers.includes(p.id)).length,
        work.length ? duration(work.reduce((a, b) => a + b.workMs, 0)) : '—',
        p.state ??
          active?.fault ??
          (active?.inFlight ? 'Unfinished' : p.dispatched ? 'Recorded' : 'Declared'),
      ]
    }),
  )
  panel(
    'Participants',
    rows.length
      ? table(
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
        )
      : small('No participants recorded.'),
    small(
      'Work sums recorded pickup-to-result durations. Read counts distinct posts returned, including lists and searches.',
    ),
  )
  if (loops.length)
    panel(
      'Paused chains',
      table(
        ['From', 'Topic', 'To', 'Repetitions', 'Depth', 'Post', 'Loop'],
        loops.map(({ g, loop }) => [
          role(label(g, loop.from)),
          loop.topic,
          role(label(g, loop.to)),
          loop.repetitions,
          loop.depth,
          button(short(loop.postId), () => openBoard(g, loop.postId)),
          button(short(loop.id), () => openTime(g, loop.id)),
        ]),
      ),
    )
  const actions = events.filter((e) => e.type === 'leader.action')
  const inputs = count('user.input')
  if (inputs || actions.length)
    panel(
      'Leader coordination',
      table(
        ['Human inputs', 'Messages', 'Follow-ups', 'Interrupts'],
        [
          [
            inputs ? button(String(inputs), () => openTime(null, '', 'Human')) : 0,
            ...['message', 'followup', 'interrupt'].map(
              (k) => actions.filter((e) => e.action === k).length,
            ),
          ],
        ],
      ),
    )
  if (recorded)
    panel(
      'Dispatch sources',
      table(
        ['Assignments', 'Subscriptions', 'Answers', 'Mixed', 'Unknown'],
        [
          ['assignment', 'subscription', 'answer', 'mixed', 'unknown'].map(
            (k) => batches.filter((b) => b.source === k).length,
          ),
        ],
      ),
    )
  if (batches.length)
    panel(
      'Batch timing',
      table(
        ['Batch', 'Member', 'Source', 'Queue', 'Pickup', 'Work', 'Outcome'],
        batches
          .slice()
          .reverse()
          .map((b) => [
            button(short(b.batchId), () => openTime(null, b.batchId)),
            role(b.role),
            b.source,
            duration(b.waitMs),
            duration(b.pickupMs),
            duration(b.workMs),
            b.fault ?? b.outcome ?? (b.closed ? 'Unfinished' : 'Awaiting result'),
          ]),
      ),
    )
  const files = new Map(
    events.filter((e) => e.type === 'playbook.activated').map((e) => [e.activationId, e.files]),
  )
  panel(
    'Observation coverage',
    table(
      ['Playbook', 'Board', 'Recorded activations', 'Questions raised', 'Pending questions'],
      groups.map((g) => [
        g.playbook,
        g.board ? button('Open Board →', () => openBoard(g)) : 'Unavailable',
        g.runs.length,
        g.runs.length ? g.events.filter((e) => e.type === 'question.raised').length : '—',
        g.active?.openQuestions ?? '—',
      ]),
    ),
    small(
      'Batch and coordination data require recordings. A missing close event leaves liveness unknown.',
    ),
    ...groups.flatMap((g) =>
      g.runs.map((r) =>
        detail(
          r.activationId,
          [g.playbook, small(date(r.started)), small(short(r.activationId))],
          files.get(r.activationId)?.length
            ? table(
                ['Effective file', 'Source', 'Layer (0 first)'],
                files.get(r.activationId).map((f) => [f.path, f.source, f.layer]),
              )
            : small('File sources were not recorded.'),
          json({
            activation: r.activationId,
            specHash: r.specHash,
            started: r.started,
            updated: r.updated,
            closed: r.closed,
            roles: r.roles,
          }),
        ),
      ),
    ),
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
    for (const member of r.runs.at(-1)?.roles ?? [])
      for (const topic of member.subscribe) add(topic, member.id, 'Declared', { topic })
  } else {
    const main = r.main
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
export function graph({ groups, label, events, controls, openTime, openBoard }) {
  const modes = ['Collaboration', 'Board graph']
  const topics = new Map()
  const all = modes.map((_, i) =>
    groups.flatMap((g) => {
      for (const p of g.posts) topics.set(label(g, p.topic), { group: g, topic: p.topic })
      return routes(g, g.events, g.posts, i).map((e) => ({
        ...e,
        group: g,
        from: label(g, e.from),
        to: label(g, e.to),
        topic: e.topic ?? (i ? (e.kind === 'Published' ? e.to : e.from) : undefined),
      }))
    }),
  )
  if (!all[0].length && all[1].length) {
    modes.reverse()
    all.reverse()
  }
  const people = groups.flatMap((g) => g.roles.map((p) => label(g, p.id)))
  if (events.some((e) => e.type === 'user.input')) people.push('Human')
  const { mode, person, kind, match } = controls(
    modes,
    people,
    (i) => all[i].map((x) => x.kind),
    'All relationships',
  )
  const boardMode = modes[mode] === 'Board graph'
  const edges = all[mode].filter(
    (x) =>
      (!person || x.from === person || x.to === person) &&
      (!kind || x.kind === kind) &&
      match({ from: x.from, to: x.to, kind: x.kind, topic: x.topic, traces: x.traces }),
  )
  const box = panel(
    boardMode ? 'Board relationships' : 'Collaboration',
    small(
      boardMode
        ? 'Publishers → topics → participants. Dashed lines show declared subscriptions. Reads include lists and searches.'
        : 'Solid lines show runtime handoffs and questions. Dashed lines show native coordination or prompt submissions.',
    ),
  )
  if (!edges.length) {
    box.append(el('p', 'muted', 'No matching relationships.'))
    return
  }
  const left = unique(edges.filter((e) => !boardMode || e.kind === 'Published').map((e) => e.from))
  const right = unique(edges.filter((e) => !boardMode || e.kind !== 'Published').map((e) => e.to))
  const middle = unique(edges.map((e) => (e.kind === 'Published' ? e.to : e.from)))
  const columns = boardMode ? [left, middle, right] : [left, right]
  const height = Math.max(...columns.map((c) => c.length)) * 62 + 36
  const { svg, draw } = chart(height)
  const x = (i) => 8 + i * (boardMode ? 337 : 674)
  const y = (i, id) => 22 + ((columns[i].indexOf(id) + 0.5) * (height - 24)) / columns[i].length
  box.append(svg)
  const declarations = new Map()
  const offsets = new Map()
  for (const e of edges) {
    const i = boardMode && e.kind !== 'Published' ? 1 : 0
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
      const topic = t.topic ?? e.topic
      if (t.postId || e.group.posts.some((p) => p.topic === topic))
        links.append(
          button(t.postId ? 'Post ' + short(t.postId) : topic, () =>
            openBoard(e.group, t.postId ?? '', undefined, t.postId ? undefined : topic),
          ),
        )
      const id = t.event ?? t.batchId ?? t.questionId
      if (id) links.append(button('Timeline →', () => openTime(e.group, id)))
      row.append(links)
    }
    interactive(path, e.from + ' → ' + e.to + ' · ' + e.kind, () => {
      row.open = !row.open
      row.scrollIntoView({ block: 'nearest' })
    })
    box.append(row)
  }
  columns.forEach((nodes, i) => {
    const topic = boardMode && i === 1
    draw(
      'text',
      { x: x(i) + 105, y: 17, 'text-anchor': 'middle', class: 'axis' },
      (boardMode ? ['Publisher', 'Topic', 'Participant'] : ['From', 'To'])[i],
    )
    for (const id of nodes) {
      const declaredOnly = topic && !topics.has(id)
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
        if (!topic) return openTime(null, '', id)
        if (!declaredOnly) return openBoard(topics.get(id).group, '', undefined, topics.get(id).topic)
        const row = declarations.get(id)
        row.open = true
        row.scrollIntoView({ block: 'nearest' })
      })
    }
  })
}
function coverSummary(e) {
  return e.role === 'leader'
    ? 'Returned to Leader'
    : [e.role, duration(e.durationMs), e.reason ?? 'Reason not recorded'].join(' · ')
}

function eventSummary(e) {
  if (e.type === 'main.cover') return coverSummary(e)
  if (e.type === 'member.queued') return [e.trigger?.kind, e.trigger?.topic].filter(Boolean).join(' · ')
  if (e.operation) {
    const { zone, action, detail } = e.operation
    return [zone, action, detail?.text ?? e.topic ?? detail?.role].filter(Boolean).join(' · ')
  }
  if (e.type === 'user.input') return humanPreview(e)
  if (e.loopId)
    return [e.from + ' → ' + e.to, e.topic, e.repetitions + ' repetitions', 'depth ' + e.depth].join(
      ' · ',
    )
  if (e.action) return '→ ' + e.role + ' · ' + e.action
  return e.topic ?? e.reason ?? short(e.batchId) ?? ''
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
  return e.operation?.member ?? e.role ?? e.from ?? main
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

function batchControls(batches, selected, openTime) {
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
  picker.onchange = () => openTime(null, picker.value)
  const row = el('div', 'row timing', picker)
  if (selected) row.append(button('Show all', () => openTime(null, ''), 'secondary'))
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
      const focus = button(label, () => openTime(null, max.b.batchId), 'secondary ' + phase)
      focus.title = max.b.role + ' · ' + short(max.b.batchId)
      focus.setAttribute('aria-label', 'Longest ' + label + ' · ' + focus.title)
      row.append(focus)
    }
  }
  return row
}

// A single Main Session can lead several Playbooks. Each child binding is a separate
// trace, including replacements that share a member lane.
export function contextSeries(groups, label, main, context, person) {
  if (!context) return []
  const lines = []
  const points = (id) => (Object.hasOwn(context, id) ? context[id] : [])
  if (!person || groups.some((g) => label(g, g.main) === person))
    lines.push({ name: 'Main', session: main, points: points(main) })
  for (const g of groups) {
    const seen = new Set()
    for (const e of g.events) {
      if (e.type !== 'member.bound' || e.backend !== 'codex' || !e.session || seen.has(e.session))
        continue
      seen.add(e.session)
      const name = label(g, e.role)
      if (!person || name === person) lines.push({ name, session: e.session, points: points(e.session) })
    }
  }
  return lines
}

function timeAxis(start, end) {
  const crossDay =
    end - start >= 10000 && new Date(start).toDateString() !== new Date(end).toDateString()
  const tick = (t) =>
    crossDay
      ? date(t)
      : clock(t) +
        (end - start < 10000 ? '.' + String(new Date(t).getMilliseconds()).padStart(3, '0') : '')
  const scale = (t) => 155 + 725 * Math.min(1, Math.max(0, (t - start) / Math.max(end - start, 1)))
  function axis(draw, bottom) {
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
        y2: bottom,
        stroke: '#e7ebe9',
        'stroke-dasharray': '3 4',
      })
      if (end <= start) break
    }
  }
  return { scale, axis, tick }
}

export function contextRows(lines, { from, to }) {
  const traces = []
  let peak = 0
  for (const line of lines) {
    const points = line.points.filter((p) => p.time >= from && p.time <= to)
    if (points.length) traces.push({ ...line, points })
    for (const p of points) peak = Math.max(peak, p.used)
  }
  return { rows: Map.groupBy(traces, (line) => line.name), peak }
}

function contextChart(lines, range) {
  $('#usage').hidden = !lines.length
  const plot = $('#usage .plot')
  plot.replaceChildren()
  if (!lines.length) return
  const { rows, peak } = contextRows(lines, range)
  if (!rows.size) {
    plot.append(small('No local Codex samples in this range.'))
    return
  }
  const { scale, axis } = timeAxis(range.from, range.to)
  const { svg, draw } = chart(36 + rows.size * 80)
  svg.classList.add('context')
  axis(draw, 26 + rows.size * 80)
  const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })
  const tokens = (p) =>
    p.used.toLocaleString('en') + (p.window ? ' / ' + p.window.toLocaleString('en') : '') + ' tokens'
  let bottom = 96
  for (const [name, traces] of rows) {
    const title = draw('text', { x: 6, y: bottom - 37 }, name.length > 18 ? short(name) : name)
    const hint = document.createElementNS(svg.namespaceURI, 'title')
    hint.textContent = name
    title.append(hint)
    draw('line', { x1: 155, x2: 880, y1: bottom, y2: bottom, stroke: '#dbe3de' })
    const y = (p) => bottom - (58 * p.used) / Math.max(peak, 1)
    let latest
    for (const { session, points } of traces) {
      const last = points.at(-1)
      if (!latest || last.time > latest.time) latest = last
      draw('polyline', { points: points.map((p) => scale(p.time) + ',' + y(p)).join(' ') })
      for (const p of points) {
        const dot = draw('circle', { cx: scale(p.time), cy: y(p), r: p === last ? 3.5 : 2 })
        const tip = document.createElementNS(svg.namespaceURI, 'title')
        tip.textContent = [name, short(session), new Date(p.time).toLocaleString(), tokens(p)].join(
          ' · ',
        )
        dot.append(tip)
      }
    }
    const percent = latest.window ? ' · ' + Math.round((100 * latest.used) / latest.window) + '%' : ''
    draw('text', { x: 6, y: bottom - 15, class: 'axis' }, compact.format(latest.used) + percent)
    bottom += 80
  }
  plot.append(
    small(
      'Latest tokens per member in this range. Shared scale from 0 to ' +
        peak.toLocaleString('en') +
        ' tokens. Hover over a sample for its time and window.',
    ),
    svg,
  )
}

function bounds(first, last, range) {
  return {
    from: range.start ?? (range.minutes ? Math.max(first, last - range.minutes * 60000) : first),
    to: range.end ?? last,
  }
}

// @spec Presets follow the latest observation, even when reviewing an old session.
// @case id=partial-batch,desc=batch crosses the selected boundary,expect=zoom stays inside the range
// @link docs/observation.md#reading-the-timeline
export function timelineWindows(first, last, ranges, work, batchId) {
  const { from, to } = bounds(first, last, ranges.activity)
  const batches = work
    .map((b) => ({ b, ...timing(b, b.updated) }))
    .filter((item) => item.end >= from && item.start <= to)
  const focus = batches.find(({ b }) => b.batchId === batchId)
  const start = focus ? Math.max(from, focus.start) : from
  const end = focus ? Math.min(to, focus.end) : to
  return { from, to, start, end, batches, focus, usage: bounds(first, last, ranges.usage) }
}

// @spec Only plotted intervals and markers create lanes. The participant picker keeps the full roster.
// @link docs/observation.md#reading-the-timeline
export function activityLanes({ participants, events, visible, who, start, end, batches, focus }) {
  const markers = new Map([
    ['user.input', 'point'],
    ['leader.action', 'point'],
    ['board.published', 'point'],
    ['playbook.activated', 'point'],
    ['playbook.closed', 'point'],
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
  const intervals = batches.filter(
    (item) =>
      participants.includes(item.b.role) &&
      (!focus || item === focus || (item.end > start && item.start < end)),
  )
  const active = new Set(intervals.map(({ b }) => b.role))
  const points = []
  for (const e of events) {
    if (!visible(e)) continue
    const marker = e.kind === 'progress' ? 'progress' : e.operation ? 'point' : markers.get(e.type)
    if (!marker || (e.type === 'member.failed' && faults.has(e.batchId))) continue
    const time = Date.parse(e.time)
    if (time < start || time > end) continue
    const name = who(e)
    active.add(name)
    points.push({ e, name, time, marker })
  }
  return { names: participants.filter((name) => active.has(name)), intervals, points, faults }
}

export function timeline({
  linkedBatch,
  activity,
  usage,
  context,
  main,
  groups,
  label,
  events,
  batches: work,
  controls,
  openTime,
  openBoard,
}) {
  const byName = new Map(groups.map((g) => [g.playbook, g]))
  const who = (e) => {
    const g = byName.get(e.playbook)
    return label(g, actor(e, g.main))
  }
  const participants = unique([
    ...groups.flatMap((g) => g.roles.map((p) => label(g, p.id))),
    ...events.map(who),
  ])
  if (!events.length) {
    $('#activity .plot').replaceChildren()
    $('#usage .plot').replaceChildren()
    panel('Event timeline', small('No events recorded.'))
    return
  }
  const search = $('#tools input')
  const allLines = contextSeries(groups, label, main, context)
  let last = Date.parse(events.at(-1).time)
  if (groups.some((g) => g.active)) {
    for (const line of allLines) last = Math.max(last, line.points.at(-1)?.time ?? last)
  }
  const {
    from,
    to,
    start,
    end,
    batches,
    focus,
    usage: usageRange,
  } = timelineWindows(
    Date.parse(events[0].time),
    last,
    { activity: activity.range, usage: usage.range },
    work,
    search.value,
  )
  // An automatically linked batch can slide out of a rolling Activity window.
  if (!focus && linkedBatch && linkedBatch === search.value) search.value = ''
  const { person, kind, match } = controls(
    [],
    participants,
    events.map((e) => e.type),
    'All event types',
  )
  const zone = $('#zone').value
  const visible = (e) => {
    const g = byName.get(e.playbook)
    return (
      (!zone || e.operation?.zone === zone) &&
      (!kind || e.type === kind) &&
      (!person ||
        who(e) === person ||
        [e.type === 'main.cover' ? undefined : e.role, e.from, e.to].some(
          (id) => id && label(g, id) === person,
        ))
    )
  }
  activity.show(from, to)
  usage.show(usageRange.from, usageRange.to)
  const lines = person ? contextSeries(groups, label, main, context, person) : allLines
  contextChart(lines, usageRange)
  const lanes = activityLanes({ participants, events, visible, who, start, end, batches, focus })
  activityChart(lanes, { start, end, batches, focus, openTime, byName, label })
  const box = panel('Event timeline')
  const related = focus?.b
  const fault = lanes.faults.get(related?.batchId)
  const references = new Set(related?.triggers.flatMap((t) => [t.postId, t.questionId]).filter(Boolean))
  const queue = new Set(
    events.flatMap((e) => (related && e.batchId === related.batchId ? (e.queueIds ?? []) : [])),
  )
  const selected = events.filter(
    (e) =>
      Date.parse(e.time) >= from &&
      Date.parse(e.time) <= to &&
      visible(e) &&
      (match(e) ||
        (fault && e.faultId === fault.faultId) ||
        references.has(e.postId) ||
        references.has(e.questionId) ||
        queue.has(e.queueId)),
  )
  if (!selected.length) box.append(small('No matching events.'))
  for (const e of selected) {
    const ids = e.postIds ?? [e.postId ?? e.trigger?.postId].filter(Boolean)
    const row = detail(
      e.id,
      [el('time', '', date(e.time)), role(who(e)), e.type, small(eventSummary(e))],
      ...ids
        .filter((id) => byName.get(e.playbook).board?.messages.some((m) => m.id === id))
        .map((id) => button('Board · ' + short(id), () => openBoard(byName.get(e.playbook), id))),
      e.type === 'user.input' && typeof e.input === 'string' ? el('pre', '', e.input) : json(e),
    )
    if (selected.length === 1) row.open = true
    box.append(row)
  }
}

function activityChart(
  { names, intervals, points },
  { start, end, batches, focus, openTime, byName, label },
) {
  if (!names.length) {
    $('#activity .plot').replaceChildren(small('No activity in this range.'))
    return
  }
  const { svg, draw } = chart(names.length * 45 + 48)
  svg.classList.add('lanes')
  const y = (id) => 50 + names.indexOf(id) * 45
  const { scale, axis, tick } = timeAxis(start, end)
  axis(draw, y(names.at(-1)) + 17)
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
  $('#activity .plot').replaceChildren(
    ...(batches.length ? [batchControls(batches, focus, openTime)] : []),
    legend,
    svg,
    small(
      'Select a batch to zoom or a marker to inspect events. Unfinished intervals stop at the last observation.',
    ),
  )
  for (const item of intervals) {
    const { b } = item
    const x = scale(item.sent),
      stop = scale(item.end),
      pickup = scale(item.received),
      queued = scale(item.start)
    const spans = [
      [queued, x, 'queue'],
      [x, pickup, 'pickup'],
      [pickup, stop, b.outcome === 'completed' ? 'work' : (b.outcome ?? 'pending')],
    ]
    // An instantaneous batch still needs a visible target, including at a range boundary.
    if (queued === stop) spans.push([x, x + 3, 'point'])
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
      () => openTime(null, b.batchId),
    )
  }
  for (const { e, name, time, marker } of points) {
    const g = byName.get(e.playbook)
    const dot = draw('circle', {
      cx: scale(time),
      cy: y(name) - (name === label(g, g.main) || name === 'Human' ? 0 : 11),
      r: 6,
      class: marker,
    })
    const title =
      e.type === 'user.input'
        ? humanPreview(e)
        : e.loopId
          ? e.type + ' · ' + e.topic
          : e.type === 'main.cover'
            ? coverSummary(e)
            : (e.action ?? e.topic ?? e.reason ?? e.type)
    interactive(dot, tick(time) + ' · ' + title, () => openTime(null, e.faultId ?? e.loopId ?? e.id))
  }
}
