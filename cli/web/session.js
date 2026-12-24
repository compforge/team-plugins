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
  deliver: 'member.delivered',
  add: 'board.goal_added',
  update: 'board.goal_updated',
  complete: 'board.goal_completed',
  publish: 'board.published',
  read: 'board.read',
  list: 'board.read',
  search: 'board.read',
}

// @spec Keep one timeline entry for a Board operation also captured by the optional event journal.
// @case id=two-reads,desc=two identical reads within a millisecond,expect=two entries with their original event IDs
// @link docs/observation.md#阅读时间线
function timelineEvents(events, board) {
  if (!board) return events
  const key = (e) => JSON.stringify([e.activationId, e.time, e.type, e.role, e.postId, e.via])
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
      role: op.member,
      ...(op.action === 'deliver' && { deliveryId: op.detail.deliveryId, method: op.detail.method }),
      ...(type === 'board.read' && {
        via: op.zone === 'messages' ? op.action : op.zone,
        postIds: op.detail?.postIds ?? [],
      }),
      ...(post && { postId: post.id, topic: post.topic, kind: post.kind, input: post }),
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
function linkPosts(events, deliveries, saved) {
  const posts = new Map()
  const key = (e, id) => (saved.has(id) ? id : e.activationId + '/' + id)
  for (const e of events) {
    if (e.type === 'board.published') posts.set(key(e, e.postId), { ...e, readers: [], deliveries: [] })
    if (e.type === 'board.read')
      for (const id of e.postIds) {
        const p = posts.get(key(e, id))
        if (p && !p.readers.includes(e.role)) p.readers.push(e.role)
      }
  }
  for (const b of deliveries) {
    const t = b.trigger
    if (t.kind === 'subscription' || t.kind === 'direct')
      posts.get(key(b, t.postId))?.deliveries.push({ role: b.role, deliveryId: b.deliveryId })
  }
  return [...posts.values()]
}

function group(playbook, board, runs, recorded) {
  const events = timelineEvents(recorded, board)
  const deliveries = runs.flatMap((run) =>
    run.deliveries.map((b) => ({
      ...b,
      activationId: run.activationId,
      updated: run.updated,
      closed: run.closed,
    })),
  )
  const saved = new Set(board?.history.filter((op) => op.action === 'publish').map((op) => op.detail.id))
  const posts = linkPosts(events, deliveries, saved)
  const roles = new Map()
  const joined = new Set((board?.members ?? runs.flatMap((r) => r.roster)).map((m) => m.id))
  for (const run of runs)
    for (const r of run.roles) {
      const prior = roles.get(r.id)
      roles.set(r.id, {
        ...prior,
        ...r,
        delivered: (prior?.delivered ?? 0) + r.delivered,
        failed: (prior?.failed ?? 0) + r.failed,
      })
    }
  for (const m of board?.members ?? []) {
    const role = roles.get(m.id) ?? { id: m.id, watch: [], delivered: 0, failed: 0 }
    roles.set(m.id, { ...role, ...m })
  }
  const main = roles.has('leader') && !roles.has('main') ? 'leader' : 'main'
  const latest = runs.at(-1)
  const active =
    !latest?.closed && (!board || board.activationId === latest?.activationId) ? latest : undefined
  // The definition may use a placeholder before the first named assignment.
  // Only actual members get a lane. Show subscriptions from the latest recorded definition.
  const participants = [...roles.values()].filter(
    (p) => joined.has(p.id) || p.delivered || p.queued || p.id === main,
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
    deliveries,
    phaseIntervals: runs.flatMap((run) =>
      run.phaseIntervals.map((b) => ({ ...b, updated: run.updated })),
    ),
    active,
  }
}

function delegation(groups) {
  const rows = new Map()
  function row(playbook, role) {
    const key = playbook + '/' + role
    if (!rows.has(key)) rows.set(key, { playbook, role, assignments: 0, subscriptions: 0 })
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
  const deliveries = groups
    .flatMap((g) => g.deliveries.map((b) => ({ ...b, role: label(g, b.role) })))
    .sort((a, b) => a.queued.localeCompare(b.queued))
  const phaseIntervals = groups
    .flatMap((g) => g.phaseIntervals.map((b) => ({ ...b, role: label(g, b.role) })))
    .sort((a, b) => a.started.localeCompare(b.started))
  return { groups, label, events: timeline, deliveries, phaseIntervals, delegation: delegation(groups) }
}

// @spec Merge only the visible message window. Each Board owns its own SQL cursor.
// @case id=uneven-boards,desc=one team fills the newest page,expect=older pages keep the other team's unseen messages exactly once
// @link docs/observation.md#查看-board
export function sessionFeed(names, filters, getPage) {
  const limit = 20
  const multi = names.length > 1
  function load(playbook, before) {
    const query = { ...filters, before, limit }
    if (multi) {
      // An out-of-scope qualified ID cannot match a local address. Keep the
      // other Board's roster, goals and filter choices visible.
      const prefix = playbook + '/'
      if (query.role?.startsWith(prefix)) query.role = query.role.slice(prefix.length)
      if (query.sender?.startsWith(prefix)) {
        const [role, name] = query.sender.slice(prefix.length).split('/')
        query.sender = role === 'leader' ? 'main' : role === name ? role : role + '@' + name
      }
    }
    return getPage(playbook, query)
  }
  if (!multi) return (before) => load(names[0], before)

  function sender(pb, id) {
    if (id === 'main') return pb + '/leader/main'
    const [role, name = role] = id.split('@')
    return [pb, role, name].join('/')
  }
  const order = (a, b) => a.createdAt.localeCompare(b.createdAt) || a.playbook.localeCompare(b.playbook)
  return async function read(cursor) {
    const pages = await Promise.all(
      names.map(async (pb, i) => {
        const saved = cursor?.[i]
        if (saved && (!saved.before || saved.messages.length >= limit)) return saved
        const page = await load(pb, saved?.before)
        return {
          ...page,
          messages: [...page.messages.map((m) => ({ ...m, playbook: pb })), ...(saved?.messages ?? [])],
        }
      }),
    )
    const messages = pages
      .flatMap((p) => p.messages)
      .sort(order)
      .slice(-limit)
    const sent = new Set(messages)
    const rest = pages.map((p) => ({ ...p, messages: p.messages.filter((m) => !sent.has(m)) }))
    return {
      session: pages[0].session,
      harness: pages[0].harness,
      playbook: 'All Playbooks',
      multi: true,
      members: pages.flatMap((p) => p.members.map((m) => ({ ...m, playbook: p.playbook }))),
      goals: pages.flatMap((p) => p.goals.map((g) => ({ ...g, playbook: p.playbook }))).sort(order),
      roles: pages.flatMap((p) => p.roles.map((r) => p.playbook + '/' + r)),
      senders: pages.flatMap((p) => p.senders.map((id) => sender(p.playbook, id))),
      topics: pages.flatMap((p) => p.topics),
      matched: sum(pages, 'matched'),
      total: sum(pages, 'total'),
      messages,
      before: rest.some((p) => p.before || p.messages.length) ? rest : undefined,
    }
  }
}
