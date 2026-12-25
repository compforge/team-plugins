import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  MainClient,
  journal,
  loadPlaybook,
  ClientRegistry,
  BoardBinding,
  readBoard,
  summarize,
} from '@compforge/teamwork'
import { project, totals, playbooks, sessionFeed } from '../web/session.js'
import { activityLanes, timelineWindows, timing } from '../web/views.js'

test('a message arriving during a turn retains its own delivery link', () => {
  const role = 'editor'
  const time = '2026-01-01T00:00:00Z'
  const trigger = { kind: 'subscription', topic: 'exhibit.ready', postId: 'p', by: 'main' }
  const events = [
    {
      type: 'member.queued',
      deliveryId: 'q1',
      trigger: { kind: 'direct', postId: 'request', by: 'main', topic: '' },
    },
    { type: 'member.delivered', deliveryId: 'q1', method: 'run' },
    { type: 'member.busy' },
    { type: 'board.published', postId: 'p', topic: trigger.topic, role: 'main', kind: 'message' },
    { type: 'member.queued', deliveryId: 'q2', trigger },
    { type: 'member.idle' },
    { type: 'member.delivered', deliveryId: 'q2', method: 'run' },
  ].map((e, id) => ({ id: String(id), role, activationId: 'a', time, ...e }))
  const runs = summarize(events)
  assert.equal(runs[0].queued, 0)
  assert.deepEqual(runs[0].bySource, { direct: 1, subscription: 1 })
  assert.equal(runs[0].delegation.assignments, 1)
  assert.equal(runs[0].delegation.subscriptions, 1)
  assert.deepEqual(project({ events, runs, boards: [] }).groups[0].posts[0].deliveries, [
    { role, deliveryId: 'q2' },
  ])
})

test('Overview groups queued triggers by declared role', () => {
  const events = [
    { type: 'member.created', role: 'writer@api', definition: 'writer', name: 'api' },
    {
      type: 'member.queued',
      role: 'writer@api',
      deliveryId: 'a',
      trigger: { kind: 'direct', postId: 'request', by: 'main', topic: '' },
    },
    {
      type: 'member.queued',
      role: 'writer@ui',
      deliveryId: 'b',
      trigger: { kind: 'direct', postId: 'request', by: 'main', topic: '' },
    },
    { type: 'member.queued', role: 'editor', deliveryId: 'c', trigger: { kind: 'subscription' } },
    {
      type: 'member.queued',
      role: 'editor',
      deliveryId: 'd',
      trigger: { kind: 'heartbeat', postIds: ['request'] },
    },
    { type: 'member.queued', role: 'editor', deliveryId: 'e', trigger: { kind: 'notice', postIds: [] } },
  ].map((e, i) => ({ activationId: 'one', id: String(i), time: new Date(i * 1000).toISOString(), ...e }))
  const runs = summarize(events)
  const { delegation } = project({ events, runs, boards: [] })
  assert.deepEqual(
    delegation.map((r) => [r.role, r.assignments, r.subscriptions]),
    [
      ['writer', 2, 0],
      ['editor', 0, 1],
    ],
  )
  assert.deepEqual(
    runs[0].delegation.byRole,
    delegation.map(({ playbook, ...r }) => r),
  )
})

test('Timeline bounds busy time by idle or last observation', () => {
  const started = '2026-01-01T00:00:00Z',
    updated = '2026-01-01T02:00:00Z'
  assert.equal(timing({ started, finished: '2026-01-01T00:01:30Z' }, updated).work, 90000)
  assert.equal(timing({ started }, updated).end, Date.parse(updated))
})

test('Timeline ignores invalid timestamps when determining chart bounds', () => {
  const events = ['2026-12-01T10:00:00Z', 'bad timestamp'].map((time) => ({
    time,
    type: 'user.input',
    activationId: 'a',
    id: time,
  }))
  const view = project({ events, runs: [], boards: [] })
  assert.deepEqual(
    view.events.map((e) => e.time),
    [events[0].time],
  )
})

test('Timeline presets track the latest observation and custom ranges stay fixed', () => {
  const minute = 60000
  const window = (end, range) => timelineWindows(100, end, { activity: range, usage: range }, [])
  const recent = { minutes: 15 }
  assert.equal(window(10 * minute, recent).start, 100)
  assert.equal(window(20 * minute, recent).start, 5 * minute)
  assert.equal(window(21 * minute, recent).start, 6 * minute)
  const fixed = { start: 1000, end: 2000 }
  assert.deepEqual(window(20 * minute, fixed), window(21 * minute, fixed))
  assert.equal(window(20 * minute, fixed).end, 2000)
  assert.equal(window(20 * minute, { minutes: 0 }).start, 100)
})

test('Activity zoom and event range stay fixed while only Context usage follows new samples', () => {
  const activity = { start: 1000, end: 3000 }
  const interval = {
    id: 'focus',
    started: new Date(1500).toISOString(),
    finished: new Date(2500).toISOString(),
  }
  const view = (last, usage) => timelineWindows(0, last, { activity, usage }, [interval], 'focus')
  const { usage, ...before } = view(1000000, { minutes: 15 })
  const { usage: next, ...after } = view(1100000, { minutes: 15 })
  assert.deepEqual(usage, { from: 100000, to: 1000000 })
  assert.deepEqual(next, { from: 200000, to: 1100000 })
  assert.deepEqual(before, after)
  assert.deepEqual([after.from, after.to, after.start, after.end], [1000, 3000, 1500, 2500])
  const { usage: fixed, ...custom } = view(1100000, { start: 4000, end: 6000 })
  assert.deepEqual(fixed, { from: 4000, to: 6000 })
  assert.deepEqual(custom, before)
})

test('Timeline clips interval zoom to the selection, including partial overlap and empty ranges', () => {
  const interval = (id, start, end) => ({
    id,
    started: new Date(start).toISOString(),
    finished: new Date(end).toISOString(),
  })
  const work = [
    interval('before', 0, 90),
    interval('left', 80, 130),
    interval('queue', 180, 240),
    interval('after', 230, 260),
  ]
  const range = { start: 100, end: 200 }
  const view = (focus) =>
    timelineWindows(0, 300, { activity: range, usage: { minutes: 0 } }, work, focus)
  assert.deepEqual(
    view().phaseIntervals.map(({ b }) => b.id),
    ['left', 'queue'],
  )
  assert.equal(view('left').start, 100)
  assert.equal(view('left').end, 130)
  assert.deepEqual(view('left').usage, { from: 0, to: 300 })
  assert.equal(view('queue').start, 180)
  assert.equal(view('queue').end, 200)
  assert.equal(view('before').focus, undefined)
  assert.deepEqual([view().start, view().end], [100, 200])
  assert.deepEqual(
    timelineWindows(0, 300, { activity: { start: 140, end: 150 }, usage: { minutes: 0 } }, work)
      .phaseIntervals,
    [],
  )
})

test('Activity lanes follow visible markers and concurrent busy intervals while zooming', () => {
  const time = (ms) => new Date(ms).toISOString()
  const interval = (role, start, end) => ({
    role,
    id: role,
    started: time(start),
    finished: time(end),
  })
  const work = [interval('spanning', 0, 500), interval('short', 110, 111), interval('zoom', 120, 180)]
  const events = [
    { role: 'main', type: 'leader.action', time: time(99) },
    { role: 'Human', type: 'user.input', time: time(201) },
    { role: 'queued', type: 'member.queued', time: time(150) },
    { role: 'hidden', type: 'member.reminder', time: time(150) },
    { role: 'writer', type: 'board.published', kind: 'progress', time: time(120) },
    { role: 'reader', type: 'board.read', operation: {}, time: time(180) },
  ]
  const participants = [...work, ...events].map((e) => e.role)
  const lanes = (start, end, focus) =>
    activityLanes({
      ...timelineWindows(0, 500, { activity: { start, end }, usage: {} }, work, focus),
      participants,
      events,
      who: (e) => e.role,
      visible: (e) => e.role !== 'hidden',
    }).names
  assert.deepEqual(lanes(100, 200), ['spanning', 'short', 'zoom', 'writer', 'reader'])
  assert.deepEqual(lanes(100, 200, 'zoom'), ['spanning', 'zoom', 'writer', 'reader'])
  assert.deepEqual(lanes(501, 600), [])
  assert.deepEqual(lanes(0, 500), ['spanning', 'short', 'zoom', 'main', 'Human', 'writer', 'reader'])
})

test('CLI and the loopback inspector share the same live history', { timeout: 10000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'teamwork-inspector-'))
  const home = process.env.HOME
  process.env.HOME = cwd
  t.after(async () => {
    process.env.HOME = home
    await rm(cwd, { recursive: true, force: true })
  })
  const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url))
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' })
  const log = journal('codex', 'thread', 'full')
  const base = { time: new Date().toISOString(), activationId: 'first' }
  log.record({
    ...base,
    id: 'one',
    type: 'playbook.activated',
    playbook: 'example',
    roles: [{ id: 'main', watch: [] }],
  })
  await log.flush()
  assert.match(run('sessions').stdout, /thread/)
  assert.equal(JSON.parse(run('stats', 'thread').stdout).runs[0].roster[0].id, 'main')
  assert.equal(run('stats', '../thread').status, 1)

  // Exercise the self-contained command away from the checkout and its node_modules.
  const installed = join(cwd, 'teamwork')
  await copyFile(new URL('../dist/teamwork', import.meta.url), installed)
  const check = spawnSync(installed, ['sessions'], { cwd, encoding: 'utf8' })
  assert.equal(check.status, 0, check.stderr)
  assert.match(check.stdout, /thread/)
  const child = spawn(installed, ['inspect', 'thread'], {
    cwd,
    env: { ...process.env, CODEX_HOME: cwd },
  })
  t.after(() => child.kill())
  const [message] = await once(child.stdout, 'data')
  const url = String(message).match(/http:\/\/127\.0\.0\.1:\d+\/\S+/)[0]
  const get = (path) => fetch(new URL(path, url))
  assert.equal((await get('/sessions')).status, 404)
  assert.equal((await fetch(url, { method: 'POST' })).status, 404)
  assert.equal((await get('events/..%2Fthread')).status, 404)
  assert.equal((await get('context/absent')).status, 404)
  assert.equal((await get('context/..%2Fthread')).status, 404)
  assert.equal((await get('')).headers.get('cache-control'), 'no-store')
  assert.match(await (await get('')).text(), /Teamwork Inspector/)
  assert.equal((await get('app.js')).status, 200)
  const current = async () => (await get('events/thread')).json()
  assert.equal((await current()).runs[0].posts, 0)
  log.record({
    ...base,
    id: 'two',
    type: 'board.published',
    kind: 'message',
    role: 'main',
    topic: 'requests.recorded',
    postId: 'p',
    subscribers: [],
    input: { task: 'abc' },
  })
  await log.flush()
  assert.equal((await current()).runs[0].posts, 1)
  const catalog = async () => (await (await get('sessions')).json()).sessions
  assert.equal((await (await get('sessions')).json()).selected, 'thread')
  const before = await catalog()
  assert.equal(before[0].runs[0].posts, 1)
  assert.ok(!JSON.stringify(before).includes('abc'))
  assert.equal(before[0].name, undefined)
  const index = join(cwd, 'session_index.jsonl')
  const named = (id, name) => JSON.stringify({ id, thread_name: name }) + '\n'
  await writeFile(index, named('thread', '  展览  ') + named('reading', 'Books'))
  assert.deepEqual(await catalog(), [{ ...before[0], name: '展览' }])
  await appendFile(
    index,
    'bad\nnull\n' + named('thread', 'Gallery') + named('thread', ' ') + named('thread', 1) + '{"id":',
  )
  assert.deepEqual(await catalog(), [{ ...before[0], name: 'Gallery' }])
  assert.equal((await get('posts/..%2Fthread')).status, 404)
  for (const file of ['board.js', 'session.js', 'feed.js', 'views.js', 'ui.js', 'marked.js']) {
    assert.match((await get(file)).headers.get('content-type'), /javascript/)
  }
  const reading = journal('codex', 'reading', 'full')
  const metadata = journal('codex', 'thread', 'metadata')
  const second = { ...base, activationId: 'second' }
  const launch = {
    ...second,
    id: 'launch',
    type: 'playbook.activated',
    playbook: 'gallery',
    roles: [
      { id: 'main', watch: [] },
      { id: 'editor', watch: [] },
    ],
  }
  const goals = {
    ...second,
    id: 'goals',
    type: 'board.goal_added',
    goalId: 'lighting',
    role: 'main',
    input: 'Check lighting',
  }
  const post = {
    ...second,
    id: 'posted',
    type: 'board.published',
    kind: 'message',
    topic: 'exhibit.ready',
    role: 'main',
    postId: 'p',
    subscribers: ['editor'],
    input: {
      headline: 'Summer **exhibit**',
      notes: 'first\n~~~\nsecond',
      items: [{ id: 1 }],
      details: { stage: 'draft' },
    },
  }
  for (const writer of [reading, metadata]) {
    writer.record(launch)
    writer.record(goals)
    writer.record({ ...second, id: 'human', type: 'user.input', input: 'Only for the Leader' })
    writer.record(post)
    writer.record({
      ...second,
      id: 'seen',
      type: 'board.read',
      via: 'list',
      role: 'editor',
      postIds: ['p'],
    })
    writer.record({
      ...second,
      id: 'queued',
      type: 'member.queued',
      role: 'editor',
      deliveryId: 'q',
      trigger: { kind: 'subscription', postId: 'p', topic: post.topic, by: 'main' },
    })
    writer.record({
      ...second,
      id: 'sent',
      type: 'member.delivered',
      role: 'editor',
      deliveryId: 'q',
      method: 'run',
    })
    await writer.flush()
  }
  const expanded = await catalog()
  assert.equal(expanded.find((s) => s.session === 'reading').name, 'Books')
  await rm(index)
  assert.ok((await catalog()).every((s) => s.name === undefined))
  const summaries = expanded.flatMap((s) => s.runs)
  assert.deepEqual(summaries.map((r) => r.playbook).sort(), ['example', 'gallery', 'gallery'])
  assert.ok(summaries.every((r) => r.members.length === 1)) // Dispatch alone does not establish membership.
  assert.ok(!JSON.stringify(summaries).includes('Check lighting'))
  const [legacy, omitted] = (await current()).runs
  assert.deepEqual(legacy.goals, [])
  assert.deepEqual(omitted.goals, [
    { id: goals.goalId, playbook: 'gallery', createdAt: goals.time, updatedAt: goals.time },
  ])
  const recorded = async () => (await (await get('events/reading')).json()).runs[0]
  const open = [
    {
      id: goals.goalId,
      playbook: 'gallery',
      text: goals.input,
      createdAt: goals.time,
      updatedAt: goals.time,
    },
  ]
  assert.deepEqual((await recorded()).goals, open)
  assert.deepEqual(JSON.parse(run('stats', 'reading').stdout).runs[0].goals, open)
  assert.equal(run('board', 'reading').status, 1) // Event logs alone never create a Board.
  const stats = run('stats', 'reading').stdout
  assert.doesNotMatch(stats, /Only for the Leader/)
  assert.equal(JSON.parse(stats).runs[0].coordination.inputs, 1)
  reading.record({
    ...second,
    type: 'board.goal_completed',
    role: 'main',
    id: 'done',
    goalId: goals.goalId,
  })
  await reading.flush()
  assert.deepEqual((await recorded()).goals, [])
  const parallel = journal('codex', 'parallel', 'metadata')
  parallel.record(launch)
  for (const role of ['editor@api', 'editor@ui']) {
    parallel.record({ ...second, id: role, type: 'member.created', role, definition: 'editor' })
    parallel.record({
      ...second,
      id: 'bind-' + role,
      type: 'member.bound',
      role,
      backend: 'codex-app-server',
      harness: 'second',
      harnessType: 'codex',
    })
  }
  await parallel.flush()
  const [row] = (await catalog()).find((entry) => entry.session === 'parallel').runs
  assert.deepEqual(row.members, ['main', 'editor@api', 'editor@ui'])
  const [parallelRun] = (await (await get('events/parallel')).json()).runs
  assert.deepEqual(
    parallelRun.roster.slice(1),
    ['editor@api', 'editor@ui'].map((id) => ({
      id,
      role: 'editor',
      identity: 'gallery/editor/' + id.split('@')[1],
      name: id.split('@')[1],
      phase: 'idle',
      pending: 0,
      joinedAt: second.time,
      backend: 'codex-app-server',
      harness: 'second',
      harnessType: 'codex',
      conditions: [
        { type: 'Ready', status: 'True', reason: 'Available', lastTransitionTime: second.time },
        { type: 'Responsive', status: 'Unknown', reason: 'Idle', lastTransitionTime: second.time },
      ],
    })),
  )
  const snapshot = await current()
  const aggregate = project({ ...snapshot, boards: [] })
  const posts = aggregate.groups.flatMap((g) => g.posts)
  assert.deepEqual(
    aggregate.groups.map((g) => g.playbook),
    ['example', 'gallery'],
  )
  assert.deepEqual(project({ ...snapshot, boards: [] }, 'gallery').groups[0].posts, [posts[1]])
  assert.deepEqual(
    posts.map((p) => p.readers),
    [[], ['editor']],
  )
  assert.deepEqual(
    posts.map((p) => p.deliveries),
    [[], [{ role: 'editor', deliveryId: 'q' }]],
  )
  assert.equal(posts[1].input, undefined)
  assert.equal(posts[1].activationId, 'second')
  reading.record({
    ...second,
    id: 'report',
    type: 'board.published',
    kind: 'progress',
    topic: 'progress',
    role: 'main',
    postId: 'r',
    subscribers: [],
    input: { kind: 'progress', content: 'Lighting checked' },
  })
  await reading.flush()
  assert.equal((await recorded()).roster[0].progress.content, 'Lighting checked')
  const linked = await (await get('events/reading?board=gallery')).json()
  assert.doesNotMatch(JSON.stringify(linked), /Summer|Lighting checked/)
  assert.equal(linked.runs[0].posts, 2)
  assert.ok(!JSON.stringify(await catalog()).includes('Lighting checked'))
})

test(
  'persistent Boards isolate Playbooks and harnesses without a recording',
  { timeout: 15000 },
  async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), 'teamwork-boards-'))
    const home = process.env.HOME
    process.env.HOME = cwd
    t.after(async () => {
      process.env.HOME = home
      await rm(cwd, { recursive: true, force: true })
    })
    const cli = fileURLToPath(new URL('../dist/teamwork', import.meta.url))
    const run = (...args) => spawnSync(cli, ['board', ...args], { cwd, encoding: 'utf8' })
    const json = (...args) => {
      const result = run(...args, '--format', 'json')
      assert.equal(result.status, 0, result.stderr)
      return JSON.parse(result.stdout)
    }
    const playbook = await loadPlaybook({
      source: 'project',
      name: 'patch-review',
      directory: fileURLToPath(new URL('../../examples/patch-review', import.meta.url)),
    })
    const host = {
      log() {},
      main: new MainClient(() => {}),
      clients: new ClientRegistry(() => ({ async close() {}, run: async () => 'done' })),
    }
    const scope = { harness: 'codex', session: 'thread' }
    const first = new BoardBinding(playbook, 'Original goal', host, scope)
    first.board.completeGoal('main', first.board.goals('main')[0].id)
    assert.match(run('thread').stdout, /patch-review\/leader\/main · main · leader · idle · Joined /)
    assert.match(run('thread', '--history').stdout, /leader\/main · leader · goals · complete/)
    const message = first.sendMessage('main', {
      topic: 'changes.ready',
      content: 'Summer **exhibit**\n~~~\nsecond',
    })
    first.close()
    const second = new BoardBinding(playbook, 'Check lighting', host, scope)
    second.board.read('main', message.id)
    const progress = second.sendMessage('main', {
      kind: 'progress',
      where: 'Gallery A',
      content: 'Lighting checked',
    })
    second.close()
    new BoardBinding(playbook, 'Other harness', host, { ...scope, harness: 'dsh' }).close()
    const current = json('thread')
    assert.deepEqual(
      current.messages.map((p) => p.id),
      [message.id, progress.id],
    )
    assert.deepEqual(
      current.goals.map((g) => g.text),
      ['Check lighting'],
    )
    assert.equal(current.members[0].identity, 'patch-review/leader/main')
    assert.equal(current.history, undefined)
    const md = run('thread').stdout
    assert.match(md, /main as leader/)
    assert.match(md, /#### where\n\n~~~text\nGallery A/)
    assert.equal(current.members[0].progress.where, 'Gallery A')
    assert.match(md, /0 pending · Ready True .*Responsive Unknown/)
    assert.match(md, /Last delivery .*Last activity .*Last progress .*Last reminder /)
    assert.match(md, /~~~~text\nSummer \*\*exhibit\*\*\n~~~\nsecond\n~~~~/)
    assert.doesNotMatch(md, /Original goal|Other harness/)
    assert.deepEqual(
      json('thread', '--kind', 'progress', '--sender', 'main', '--role', 'leader').messages,
      [progress],
    )
    assert.deepEqual(json('thread', '--role', 'developer').messages, [])
    assert.equal(run('thread', '--member', 'main').status, 1)
    assert.equal(run('thread', '--history', '--sender', 'main').status, 1)
    assert.equal(json('thread', '--kind', 'message').messages.length, 1)
    const history = json('thread', '--history')
    assert.deepEqual(
      history.filter((op) => op.action === 'publish').map((op) => op.activationId),
      [first.id, second.id],
    )
    assert.equal(
      json(
        'thread',
        '--history',
        '--action',
        'complete',
        '--zone',
        'goals',
        '--search',
        'original',
        '--member',
        'patch-review/leader/main',
      ).length,
      1,
    )
    assert.equal(json('thread', '--harness', 'dsh').goals[0].text, 'Other harness')
    assert.equal(run('thread', '--kind', 'bad').status, 1)
    assert.equal(run('thread', '--format', 'bad').status, 1)
    assert.match(run('--help').stdout, /--history/)
    new BoardBinding({ ...playbook, name: 'gallery' }, 'Second Board', host, scope).close()
    assert.match(run('thread').stderr, /--playbook/)
    assert.equal(json().length, 2)
    assert.deepEqual(json('thread', '--playbook', 'patch-review'), current)
    assert.deepEqual(json('thread', '--sender', 'patch-review/leader/main'), current)
    assert.deepEqual(json('thread', '--role', 'patch-review/leader'), current)
    assert.ok(json('thread', '--history', '--member', 'patch-review/leader/main').length)
    assert.match(
      run('thread', '--playbook', 'gallery', '--role', 'patch-review/leader').stderr,
      /one Board/,
    )

    await mkdir(join(cwd, '.codex'))
    await writeFile(
      join(cwd, '.codex', 'session_index.jsonl'),
      JSON.stringify({ id: 'thread', thread_name: 'Exhibits' }),
    )
    const child = spawn(cli, ['inspect', 'thread'], {
      cwd,
      env: { ...process.env, HOME: cwd, CODEX_HOME: '' },
    })
    t.after(() => child.kill())
    const [out] = await once(child.stdout, 'data')
    const url = String(out).match(/http:\/\/127\.0\.0\.1:\d+\/\S+/)[0]
    const get = (path) => fetch(new URL(path, url))
    const catalog = await (await get('sessions')).json()
    assert.equal(catalog.sessions.length, 1)
    const [row] = catalog.sessions
    assert.equal(row.session, 'thread')
    assert.equal(row.recorded, false)
    assert.equal(row.name, 'Exhibits')
    assert.deepEqual(playbooks(row), ['gallery', 'patch-review'])
    assert.deepEqual(totals(row), { members: 2, goals: 2, messages: 2 })
    assert.doesNotMatch(JSON.stringify(catalog), /Check lighting|Second Board/)
    const board = await (await get('boards/thread/patch-review')).json()
    assert.deepEqual(board.messages, current.messages)
    assert.deepEqual(board.goals, current.goals)
    assert.deepEqual(board.members, current.members)
    assert.equal(board.history, undefined)
    const activity = await (await get('activity/thread/patch-review')).json()
    assert.equal(activity.history.length, history.length)
    assert.doesNotMatch(JSON.stringify(activity), /Summer|Lighting checked|Gallery A/)
    assert.deepEqual(activity.members[0].progress, {
      messageId: progress.id,
      reportedAt: progress.createdAt,
    })
    const view = project({ boards: [activity], events: [], runs: [] })
    assert.ok(view.groups[0].saved.has(message.id))
    assert.equal(view.groups[0].posts.length, 2)

    const live = new BoardBinding(playbook, 'Labels', host, scope)
    const reports = Array.from({ length: 42 }, (_, i) => live.board.report('main', 'Label ' + i))
    const path = 'boards/thread/patch-review'
    const page = async (params = {}) => (await get(path + '?' + new URLSearchParams(params))).json()
    const latest = await page()
    assert.equal(latest.total, 44)
    assert.deepEqual(latest.messages, reports.slice(-20))
    assert.equal(latest.before, reports[22].id)
    assert.equal(latest.after, undefined)
    assert.doesNotMatch(JSON.stringify(latest), /Summer|Lighting checked/)
    assert.equal(totals((await (await get('sessions')).json()).sessions[0]).messages, 44)
    const query = { sender: 'main', role: 'leader', kind: 'progress', query: 'LABEL' }
    const older = await page({ ...query, before: latest.before })
    assert.equal(older.matched, 42)
    assert.deepEqual(older.messages, reports.slice(2, 22))
    assert.deepEqual(
      (await page({ ...query, after: older.after, limit: 2 })).messages,
      reports.slice(22, 24),
    )
    assert.deepEqual(
      (await page({ query: message.id })).messages.map((m) => m.id),
      [message.id],
    )
    for (const key of ['sender', 'role', 'kind', 'topic']) {
      const value = key === 'kind' ? 'message' : 'absent'
      assert.equal((await page({ ...query, [key]: value })).matched, 0)
    }
    assert.equal((await get(path + '?limit=51')).status, 404)
    assert.equal((await get(path + '?before=' + latest.before + '&after=' + older.after)).status, 404)
    live.close()
    assert.equal((await get('boards/thread/..%2Fgallery')).status, 404)
    assert.equal((await get('boards/thread/absent')).status, 404)
  },
)

test(
  'view opens the printed URL and keeps serving if the browser fails',
  {
    timeout: 10000,
    skip: process.platform === 'win32',
  },
  async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), 'teamwork-view-'))
    t.after(() => rm(cwd, { recursive: true, force: true }))
    const opener = process.platform === 'darwin' ? 'open' : 'xdg-open'
    await writeFile(join(cwd, opener), '#!/bin/sh\necho "$@" > opened\nexit 1\n', { mode: 0o755 })
    const cli = fileURLToPath(new URL('../dist/teamwork', import.meta.url))
    const child = spawn(cli, ['view'], {
      cwd,
      env: { ...process.env, HOME: cwd, PATH: cwd + ':' + process.env.PATH },
    })
    t.after(() => child.kill())
    const [[out], [err]] = await Promise.all([once(child.stdout, 'data'), once(child.stderr, 'data')])
    const url = (await readFile(join(cwd, 'opened'), 'utf8')).trim()
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[^/]+\/$/)
    assert.ok(String(out).includes(url))
    assert.match(String(err), /Open the URL above manually/)
    assert.match(await (await fetch(url)).text(), /Teamwork Inspector/)
  },
)

test('Main Session joins Board actions to their journal entries once, even with observation gaps', async (t) => {
  const home = process.env.HOME
  const cwd = await mkdtemp(join(tmpdir(), 'inspector-projection-'))
  process.env.HOME = cwd
  t.after(async () => {
    process.env.HOME = home
    await rm(cwd, { recursive: true, force: true })
  })
  const pb = await loadPlaybook({
    source: 'project',
    name: 'patch-review',
    directory: fileURLToPath(new URL('../../examples/patch-review', import.meta.url)),
  })
  const scope = { session: 'work', harness: 'codex' }
  const events = []
  const host = {
    observe: (e) => events.push(e),
    main: new MainClient(() => {}),
    log() {},
    clients: new ClientRegistry(() => ({ async close() {}, run: async () => '' })),
  }
  const first = new BoardBinding(pb, 'First goal', host, scope)
  const updated = first.board.upsertGoal('main', 'Revised goal', first.board.goals('main')[0].id)
  first.board.completeGoal('main', first.board.goals('main')[0].id)
  const post = first.board.report('main', 'Evidence')
  first.close()
  const second = new BoardBinding(pb, 'Next goal', host, scope)
  const api = second.sendMessage('main', { content: 'Continue', receivers: ['developer@api'] })
    .receivers[0]
  second.bound(api, 'test')
  second.board.read(api, post.id)
  second.board.read(api, post.id)
  second.close()
  const other = new BoardBinding(
    { ...pb, name: 'other' },
    'Separate',
    { ...host, observe: undefined },
    scope,
  )
  other.board.report('main', 'Other evidence')
  other.close()
  const boards = [pb.name, 'other'].map((p) => readBoard('codex', 'work', p))
  const reads = events.filter((e) => e.via === 'read')
  const readOps = boards[0].history.filter((op) => op.zone === 'messages' && op.action === 'read')
  reads[1].time = readOps[1].time = reads[0].time
  const data = { boards, events, runs: summarize(events) }
  const { groups, events: merged, label, delegation } = project(data)
  assert.equal(groups.length, 2)
  assert.notEqual(label(groups[0], 'main'), label(groups[1], 'main'))
  assert.equal(merged.filter((e) => e.type === 'board.published').length, 3)
  assert.equal(delegation[0].assignments, 1)
  assert.equal(merged.filter((e) => e.via === 'read').length, 2)
  assert.equal(merged.filter((e) => e.operation).length, boards.flatMap((b) => b.history).length)
  assert.deepEqual(
    merged.filter((e) => e.type === 'board.goal_updated').map((e) => e.operation.detail),
    [updated],
  )
  assert.deepEqual(merged.find((e) => e.type === 'board.goal_completed').operation.detail, updated)
  assert.deepEqual(groups[0].posts[0].readers, [api])
  assert.deepEqual(groups[1].posts[0].readers, [])
  assert.equal(groups[0].runs.length, 2)
  assert.deepEqual(
    groups[0].roles.map((p) => p.id),
    ['main', api],
  )
  assert.deepEqual(
    merged.filter((e) => e.via === 'read').map((e) => e.id),
    reads.map((e) => e.id),
  )
  const scoped = project(data, 'other')
  assert.equal(scoped.groups.length, 1)
  assert.ok(scoped.events.every((e) => e.playbook === 'other'))
  assert.equal(scoped.groups[0].posts[0].input.content, 'Other evidence')
  assert.deepEqual(
    totals({
      boards: boards.map((b) => ({
        playbook: b.playbook,
        goals: b.goals.length,
        messages: b.messages.length,
        members: b.members.length,
      })),
      runs: data.runs,
    }),
    { members: 3, goals: 2, messages: 3 },
  )
})

test('An unfinished interval stops at its own last observation across activations', () => {
  const role = 'developer'
  const start = '2026-01-01T00:00:00Z'
  const end = '2026-01-01T00:00:02Z'
  const events = [
    {
      type: 'playbook.activated',
      roles: [
        { id: 'main', watch: [] },
        { id: role, watch: [] },
      ],
    },
    { type: 'member.busy', role },
    { type: 'member.reminder', role, time: end },
    {
      type: 'playbook.activated',
      roles: [{ id: 'main', watch: [] }],
      time: '2026-01-02T00:00:01Z',
      activationId: 'b',
    },
  ].map((e, i) => ({ id: String(i), activationId: 'a', time: start, playbook: 'patch-review', ...e }))
  const { phaseIntervals } = project({ events, boards: [], runs: summarize(events) })
  assert.equal(timing(phaseIntervals[0], phaseIntervals[0].updated).work, 2000)
})

test('session feed merges uneven Board pages, including ties, without skipping older posts', async () => {
  const names = ['alpha', 'beta']
  const rows = Array.from({ length: 95 }, (_, i) => ({
    id: 'm' + i,
    playbook: i < 30 || i >= 71 ? 'alpha' : i % 2 ? 'beta' : 'alpha',
    createdAt: new Date(1000 * Math.floor(i / 3)).toISOString(),
  }))
  const read = sessionFeed(names, {}, async (playbook, { before, limit }) => {
    const local = rows.filter((m) => m.playbook === playbook)
    const end = before ? local.findIndex((m) => m.id === before) : local.length
    assert.ok(end > 0)
    const messages = local.slice(Math.max(0, end - limit), end)
    return {
      playbook,
      matched: local.length,
      total: local.length,
      messages,
      before: end > limit ? messages[0].id : undefined,
      members: [{ id: 'main' }],
      goals: [{ text: 'Same goal', createdAt: rows[0].createdAt }],
      roles: ['leader'],
      senders: ['main', 'developer@api', 'reviewer'],
      topics: [],
    }
  })
  const latest = await read()
  assert.equal(latest.matched, 95)
  assert.deepEqual(
    latest.goals.map((g) => g.playbook),
    names,
  )
  assert.deepEqual(
    latest.members.map((m) => m.playbook),
    names,
  )
  assert.deepEqual(latest.senders.slice(0, 3), [
    'alpha/leader/main',
    'alpha/developer/api',
    'alpha/reviewer/reviewer',
  ])
  assert.deepEqual(latest.roles, ['alpha/leader', 'beta/leader'])
  const all = [...latest.messages]
  let page = latest
  while (page.before) {
    page = await read(page.before)
    assert.ok(page.messages.length > 0 && page.messages.length <= 20)
    all.unshift(...page.messages)
  }
  assert.deepEqual(
    all,
    rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.playbook.localeCompare(b.playbook)),
  )
})

test('qualified sender and role filters match only the chosen team and retain all rosters', async () => {
  const names = ['alpha', 'beta']
  for (const [address, local] of [
    ['leader/main', 'main'],
    ['developer/api', 'developer@api'],
    ['reviewer/reviewer', 'reviewer'],
  ]) {
    const role = address.split('/')[0]
    const read = sessionFeed(
      names,
      { sender: 'alpha/' + address, role: 'alpha/' + role, topic: 'checked' },
      async (playbook, q) => {
        assert.equal(q.topic, 'checked')
        const matched = Number(q.sender === local && q.role === role)
        return {
          playbook,
          matched,
          total: 1,
          messages: matched ? [{ id: 'one', createdAt: '2026' }] : [],
          members: [{ id: local }],
          goals: [],
          roles: [role],
          senders: [local],
          topics: ['checked'],
        }
      },
    )
    const page = await read()
    assert.deepEqual(
      page.messages.map((m) => m.playbook),
      ['alpha'],
    )
    assert.equal(page.matched, 1)
    assert.equal(page.total, 2)
    assert.equal(page.members.length, 2)
    assert.equal(page.before, undefined)
  }
})

test('Inspector distinguishes loop advisories from controller faults and reminder expiry', () => {
  const events = ['controller.triggered', 'controller.failed', 'system_message.expired'].map((type) => ({
    type,
    source: 'loop',
    time: new Date(100).toISOString(),
  }))
  const lanes = activityLanes({
    participants: ['main'],
    events,
    visible: () => true,
    who: () => 'main',
    start: 0,
    end: 200,
    phaseIntervals: [],
  })
  assert.deepEqual(
    lanes.points.map((p) => p.marker),
    ['loop', 'error', 'point'],
  )
})

test('Inspector only counts published progress, even if a probe has the same kind', () => {
  const time = new Date(100).toISOString()
  const lanes = activityLanes({
    participants: ['writer'],
    events: [
      { type: 'member.probed', kind: 'health', condition: { status: 'True' }, time },
      { type: 'member.probed', kind: 'progress', condition: { status: 'Unknown' }, time },
      { type: 'board.published', kind: 'progress', time },
    ],
    visible: () => true,
    who: () => 'writer',
    start: 0,
    end: 200,
    phaseIntervals: [],
  })
  assert.deepEqual(
    lanes.points.map((p) => p.marker),
    ['probe-True', 'probe-Unknown', 'progress'],
  )
})

test('Activity follows the projected phase across deliveries, silence, recovery and faults', () => {
  const role = 'worker'
  const time = (i) => new Date(i * 1000).toISOString()
  const events = [
    { type: 'member.created', definition: role, name: role },
    { type: 'member.queued', deliveryId: 'a', trigger: { kind: 'direct' } },
    { type: 'member.busy' },
    { type: 'member.delivered', deliveryId: 'a', method: 'run' },
    { type: 'member.activity', activity: { kind: 'tool', startedAt: time(4) } },
    { type: 'member.activity', activity: { kind: 'tool', startedAt: time(4) } },
    { type: 'member.silent' },
    {
      type: 'member.probed',
      kind: 'health',
      condition: { type: 'Healthy', status: 'True', lastProbeTime: time(7) },
    },
    { type: 'member.queued', deliveryId: 'b', trigger: { kind: 'direct' } },
    { type: 'member.activity', activity: { kind: 'model', startedAt: time(9) } },
    { type: 'member.failed' },
    { type: 'member.idle' },
    { type: 'member.busy' },
    { type: 'member.delivered', deliveryId: 'b', method: 'run' },
    { type: 'member.faulted', reason: 'disconnected', faultId: 'fault' },
    { type: 'member.queued', deliveryId: 'blocked', trigger: { kind: 'direct' } },
    { type: 'playbook.closed', reason: 'shutdown' },
  ].map((e, i) => ({ ...e, role, id: 'ev' + i, activationId: 'one', time: time(i) }))
  const [run] = summarize(events)
  const { phaseIntervals } = project({ events, runs: [run], boards: [] })
  assert.deepEqual(
    phaseIntervals.map((b) => [b.phase, b.started, b.finished]),
    [
      ['queued', time(1), time(2)],
      ['running', time(2), time(11)],
      ['queued', time(11), time(12)],
      ['running', time(12), time(14)],
      ['faulted', time(14), undefined],
    ],
  )
  assert.deepEqual(
    phaseIntervals[1].states.map((s) => [s.time, s.silent, s.responsive]),
    [
      [time(2), false, 'Unknown'],
      [time(4), false, 'True'],
      [time(6), true, 'Unknown'],
      [time(9), false, 'True'],
    ],
  )
  assert.equal(phaseIntervals[4].states[0].ready, 'False')
  assert.equal(phaseIntervals[4].fault, 'disconnected')
  assert.equal(phaseIntervals[4].updated, time(16))
  assert.equal(run.roles[0].busy, false)
  assert.deepEqual(
    run.busyIntervals.map((b) => b.id),
    ['ev2', 'ev12'],
  )
  assert.equal(run.busyIntervals[1].fault, 'disconnected')
})

test('Inspector marks messages, checks and system advisories separately', () => {
  const events = [
    { type: 'board.published', kind: 'message', operation: {} },
    { type: 'member.delivered', operation: {} },
    { type: 'member.failed' },
    { type: 'member.faulted' },
    { type: 'member.probed', kind: 'health', condition: { status: 'False' } },
    { type: 'member.reminder' },
    { type: 'controller.triggered', source: 'leader-heartbeat' },
    { type: 'controller.triggered', source: 'silence' },
    { type: 'controller.triggered', source: 'loop' },
  ].map((e) => ({ ...e, time: new Date(100).toISOString() }))
  const { points } = activityLanes({
    participants: ['main'],
    events,
    visible: () => true,
    who: () => 'main',
    start: 0,
    end: 200,
    phaseIntervals: [],
  })
  assert.deepEqual(
    points.map((p) => p.marker),
    ['message', 'message', 'error', 'error', 'probe-False', 'heartbeat', 'heartbeat', 'silence', 'loop'],
  )
})
