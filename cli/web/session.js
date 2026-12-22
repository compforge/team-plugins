const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0)

export function playbooks(row) {
  return [...new Set([...row.boards, ...row.runs].map((x) => x.playbook).filter(Boolean))].sort()
}

// A Board already includes every activation. Never add its journal counts a second time.
export function totals(row) {
  const boards = row.boards.filter((b) => !b.unavailable)
  const extra = row.runs.filter((r) => !boards.some((b) => b.playbook === r.playbook))
  const members = new Set(
    extra.flatMap((r) => r.members.map((id) => [r.playbook ?? r.activationId, id].join('/'))),
  )
  return {
    members: sum(boards, 'members') + members.size,
    goals: boards.length ? sum(boards, 'goals') : '—',
    messages: sum(boards, 'messages') + sum(extra, 'posts'),
  }
}

const operationTypes = {
  join: 'member.joined',
  resume: 'board.resumed',
  wake: 'member.received',
  cover: 'main.cover',
  add: 'board.goal_added',
  complete: 'board.goal_completed',
  publish: 'board.published',
  read: 'board.read',
  list: 'board.read',
  search: 'board.read',
}

// @spec Keep one timeline entry for a Board operation also captured by the optional event journal.
// @case id=two-reads,desc=two identical reads within a millisecond,expect=two entries with their original batch IDs
// @link docs/observation.md#reading-the-timeline
function timelineEvents(events, board) {
  if (!board) return events
  // Older cover records may have separate Board and journal timestamps.
  const key = (e) =>
    JSON.stringify([
      e.activationId,
      e.type === 'main.cover' ? null : e.time,
      e.type,
      e.role,
      e.postId,
      e.via,
    ])
  const recorded = Map.groupBy(events, key)
  const merged = new Map()
  const extra = []
  for (const [i, op] of board.history.entries()) {
    const post = op.action === 'publish' ? op.detail : undefined
    const type = operationTypes[op.action] ?? op.action
    const e = {
      id: board.playbook + '/operation/' + i,
      activationId: op.activationId,
      time: op.time,
      type,
      role: op.action === 'cover' ? op.role : op.member,
      ...(type === 'board.read' && {
        via: op.zone === 'messages' ? op.action : op.zone,
        postIds: op.detail?.postIds ?? [],
      }),
      ...(post && { postId: post.id, topic: post.topic, kind: post.kind, input: post.input }),
      operation: op,
    }
    const original = recorded.get(key(e))?.shift()
    if (original) merged.set(original, { ...original, time: op.time, operation: op })
    else extra.push(e)
  }
  return [...events.map((e) => merged.get(e) ?? e), ...extra].sort((a, b) =>
    a.time.localeCompare(b.time),
  )
}

// IDs for durable messages belong to a Board. Journal-only references remain local to the run.
function linkPosts(events, batches, saved) {
  const posts = new Map()
  const key = (e, id) => (saved.has(id) ? id : e.activationId + '/' + id)
  for (const e of events) {
    if (e.type === 'board.published') posts.set(key(e, e.postId), { ...e, readers: [], batches: [] })
    if (e.type === 'board.read')
      for (const id of e.postIds) {
        const p = posts.get(key(e, id))
        if (p && !p.readers.includes(e.role)) p.readers.push(e.role)
      }
  }
  for (const b of batches)
    for (const t of b.triggers)
      if (t.kind === 'subscription')
        posts
          .get(key(b, t.postId))
          ?.batches.push({ role: b.role, batchId: b.batchId, steeredAt: t.steeredAt })
  return [...posts.values()]
}

function group(playbook, board, runs, recorded) {
  const events = timelineEvents(recorded, board)
  const batches = runs.flatMap((run) =>
    run.batches.map((b) => ({
      ...b,
      activationId: run.activationId,
      updated: run.updated,
      closed: run.closed,
    })),
  )
  const saved = new Set(board?.history.filter((op) => op.action === 'publish').map((op) => op.detail.id))
  const posts = linkPosts(events, batches, saved)
  const roles = new Map()
  const joined = new Set((board?.members ?? runs.flatMap((r) => r.roster)).map((m) => m.id))
  for (const run of runs)
    for (const r of run.roles) {
      const prior = roles.get(r.id)
      roles.set(r.id, {
        ...prior,
        ...r,
        dispatched: (prior?.dispatched ?? 0) + r.dispatched,
        failed: (prior?.failed ?? 0) + r.failed,
      })
    }
  for (const m of board?.members ?? []) {
    const role = roles.get(m.id) ?? { id: m.id, subscribe: [], dispatched: 0, failed: 0 }
    roles.set(m.id, { ...role, state: m.state })
  }
  const main = roles.has('leader') && !roles.has('main') ? 'leader' : 'main'
  const latest = runs.at(-1)
  const active =
    !latest?.closed && (!board || board.activationId === latest?.activationId) ? latest : undefined
  // The definition may use a placeholder before the first named assignment.
  // Only actual members get a lane. Show subscriptions from the latest recorded definition.
  const participants = [...roles.values()].filter(
    (p) => joined.has(p.id) || p.dispatched || p.queued || p.id === main,
  )
  return {
    playbook,
    main,
    board,
    runs,
    roles: participants,
    joined: joined.size,
    events,
    posts,
    saved,
    batches,
    active,
  }
}

// Coverage comes only from the merged timeline, which can include Board-only switches.
function delegation(groups, timeline) {
  const rows = new Map()
  function row(playbook, role) {
    const key = playbook + '/' + role
    if (!rows.has(key))
      rows.set(key, { playbook, role, assignments: 0, subscriptions: 0, covers: [], coverMs: 0 })
    return rows.get(key)
  }
  for (const g of groups) {
    for (const run of g.runs) {
      for (const entry of run.delegation.byRole) {
        const r = row(g.playbook, entry.role)
        r.assignments += entry.assignments
        r.subscriptions += entry.subscriptions
      }
    }
  }
  for (const e of timeline) {
    if (e.type !== 'main.cover' || e.role === 'leader') continue
    const r = row(e.playbook, e.role)
    r.covers.push(e)
    r.coverMs += e.durationMs
  }
  return [...rows.values()]
}

// @spec Keep the Playbook boundary even when two roles, topics or members have the same name.
export function project({ boards, runs, events }, filter = '') {
  const names = new Map(runs.map((r) => [r.activationId, r.playbook]))
  for (const b of boards) for (const op of b.history) names.set(op.activationId, b.playbook)
  const name = (r) => names.get(r.activationId) ?? 'Unknown'
  const grouped = Map.groupBy(events, name)
  const scopes = new Set([...boards.map((b) => b.playbook), ...grouped.keys()])
  const groups = [...scopes]
    .filter((p) => !filter || p === filter)
    .map((p) =>
      group(
        p,
        boards.find((b) => b.playbook === p),
        runs.filter((r) => name(r) === p),
        grouped.get(p) ?? [],
      ),
    )
  const label = (g, id) => (groups.length > 1 && id !== 'Human' ? g.playbook + '/' + id : id)
  const timeline = groups
    .flatMap((g) => g.events.map((e) => ({ ...e, playbook: g.playbook })))
    .filter((e) => Number.isFinite(Date.parse(e.time)))
    .sort((a, b) => a.time.localeCompare(b.time))
  const batches = groups
    .flatMap((g) => g.batches.map((b) => ({ ...b, role: label(g, b.role) })))
    .sort((a, b) => a.started.localeCompare(b.started))
  // Board-only activations and partial journals also have switches. Measure after merging both sources.
  const ends = new Map()
  for (let i = timeline.length - 1; i >= 0; i--) {
    const e = timeline[i]
    const time = Date.parse(e.time)
    if (!ends.has(e.activationId)) ends.set(e.activationId, time)
    if (e.type !== 'main.cover') continue
    if (e.role !== 'leader') {
      e.reason ??= e.operation?.detail?.reason
      e.durationMs = ends.get(e.activationId) - time
    }
    ends.set(e.activationId, time)
  }
  return { groups, label, events: timeline, batches, delegation: delegation(groups, timeline) }
}
