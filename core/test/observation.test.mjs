import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import {
  loadPlaybook,
  RunnerRegistry,
  PlaybookRun,
  journal,
  summarize,
  sessions,
  readEvents,
} from '../dist/index.js'

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'tw-events-'))
  const before = process.env.HOME
  process.env.HOME = dir
  t.after(async () => {
    process.env.HOME = before
    await rm(dir, { recursive: true, force: true })
  })
  return join(dir, '.teamwork/sessions/codex')
}

test('activation records file provenance without workspace paths or definition text', async (t) => {
  await fixture(t)
  const playbook = await loadPlaybook({
    source: 'project',
    name: 'patch-review',
    directory: 'examples/patch-review',
  })
  const log = journal('codex', 'sources', 'metadata')
  new PlaybookRun(playbook, 'Check dates', { observe: log.record, notify() {}, log() {} }).close()
  await log.flush()
  const {
    events: [event],
  } = await readEvents('codex', 'sources')
  assert.deepEqual(event.files, playbook.files)
  assert.deepEqual(
    event.files.find((f) => f.path === 'roles/developer/ROLE.md'),
    {
      path: 'roles/developer/ROLE.md',
      source: 'project',
      layer: 0,
    },
  )
  assert.ok(!JSON.stringify(event).includes(playbook.directory))
  assert.ok(!JSON.stringify(event).includes(playbook.leader.description))
})

test('fan-in retains both causes and later assignments still dispatch', async (t) => {
  const root = await fixture(t)
  const playbook = await loadPlaybook({
    source: 'project',
    name: 'patch-review',
    directory: 'examples/patch-review',
  })
  const log = journal('codex', 'session', 'full')
  const run = new PlaybookRun(playbook, 'Goal', {
    observe: log.record,
    runners: new RunnerRegistry(({ spec: { role } }) => ({
      async run() {
        run.received(role.id)
        return 'done'
      },
    })),
    notify() {},
    log() {},
  })
  run.sendMessage('main', { content: 'start', receivers: ['developer'] }).receivers[0]
  await tick()
  const submit = (text) => run.sendMessage('developer', { topic: 'changes.ready', content: text })
  assert.throws(() => submit(''))
  const posts = [submit('a'), submit('b')]
  await tick()
  run.board.read('reviewer', posts[0].id)
  run.board.list('reviewer', { query: 'b' })
  run.sendMessage('main', { content: 'next', receivers: ['developer'] }).receivers[0]
  await tick()
  run.close()
  await log.flush()
  const { events, skipped } = await readEvents('codex', 'session')
  assert.equal(skipped, 0)
  const [stats] = summarize(events)
  assert.equal(events[0].type, 'playbook.activated')
  assert.equal(events[0].playbook, 'patch-review')
  assert.equal(events.at(-1).type, 'playbook.closed')
  assert.equal(stats.playbook, 'patch-review')
  assert.equal(stats.closed, 'exit')
  assert.equal(stats.posts, 4)
  assert.equal(stats.dispatches, 3)
  assert.equal(stats.bySource.subscription, 1)
  assert.equal(stats.delegation.assignments, 2)
  assert.equal(stats.delegation.subscriptions, 2)
  assert.equal(stats.queued, 0)
  assert.deepEqual(stats.loops, [])
  assert.deepEqual(
    stats.batches[1].triggers.map((t) => t.postId),
    posts.map((p) => p.id),
  )
  assert.deepEqual(
    events.filter((e) => e.type === 'board.read').map((e) => e.via),
    ['read', 'search'],
  )
  assert.equal((await stat(join(root, 'session/events.jsonl'))).mode & 0o777, 0o600)
})

test('live and recorded rosters follow actual membership across receipts and recovery', async (t) => {
  const playbook = await loadPlaybook({
    source: 'project',
    name: 'patch-review',
    directory: 'examples/patch-review',
  })
  t.mock.timers.enable({ apis: ['Date'] })
  const events = []
  let turn = Promise.withResolvers()
  const run = new PlaybookRun(playbook, 'Goal', {
    observe: (e) => events.push(e),
    runners: new RunnerRegistry(() => ({ run: () => turn.promise })),
    notify() {},
    log() {},
  })
  t.after(() => run.close())
  const check = () => {
    const members = run.board.members('main')
    assert.deepEqual(summarize(events)[0].roster, members)
    assert.equal(members[0].id, 'main')
    return members.slice(1)
  }
  const api = run.sendMessage('main', { content: 'test', receivers: ['developer@api'] }).receivers[0]
  run.sendMessage('main', { content: 'review', receivers: ['developer'] }).receivers[0]
  await tick()
  assert.deepEqual(
    check().map((m) => [m.id, m.phase, m.current.phase, m.joinedAt]),
    [
      [api, 'running', 'dispatched', undefined],
      ['developer', 'running', 'dispatched', undefined],
    ],
  )
  run.bound(api, 'test', 'first')
  const [joined] = check()
  assert.equal(joined.id, api)
  assert.equal(joined.role, 'developer')
  assert.equal(joined.current.phase, 'dispatched')
  assert.equal(joined.lastWakeAt, undefined)
  t.mock.timers.tick(10)
  run.received(api)
  run.received('developer')
  const [apiMember, developer] = check()
  assert.equal(developer.id, 'developer')
  assert.equal(developer.lastWakeAt, developer.joinedAt)
  assert.equal(apiMember.current.phase, 'working')
  assert.ok(apiMember.lastWakeAt > joined.joinedAt)
  t.mock.timers.tick(10)
  run.received(api)
  run.fault(api, 'disconnected')
  turn.resolve('done')
  await tick()
  assert.equal(check()[0].phase, 'faulted')
  run.recover(api, run.status().members.find((m) => m.id === api).fault.id)
  run.bound(api, 'test', 'replacement')
  const { current, ...prior } = apiMember
  assert.deepEqual(check()[0], { ...prior, phase: 'idle', lastActiveAt: new Date().toISOString() })
  turn = Promise.withResolvers()
  run.sendMessage('main', { content: 'follow-up', receivers: ['developer@api'] }).receivers[0]
  assert.equal(check()[0].phase, 'queued')
  await tick()
  assert.equal(check()[0].lastWakeAt, apiMember.lastWakeAt)
  run.received(api)
  turn.resolve('done')
  await tick()
  const final = check()[0]
  assert.equal(final.joinedAt, joined.joinedAt)
  assert.ok(final.lastWakeAt > apiMember.lastWakeAt)
  assert.equal(final.phase, 'idle')
  assert.deepEqual(run.board.members(api).slice(1), check())
})

test('activity, published progress and reminders have independent clocks', async (t) => {
  const playbook = await loadPlaybook({
    source: 'project',
    name: 'patch-review',
    directory: 'examples/patch-review',
  })
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] })
  const events = []
  const turn = Promise.withResolvers()
  const run = new PlaybookRun(playbook, 'Goal', {
    observe: (event) => events.push(event),
    runners: new RunnerRegistry(() => ({ run: () => turn.promise })),
    notify() {},
    log() {},
  })
  t.after(() => run.close())
  const id = run.sendMessage('main', { content: 'test', receivers: ['developer@api'] }).receivers[0]
  await tick()
  run.received(id)
  const batch = run.status().members[1].current.batchId
  const report = run.progress(id, batch, 'Running tests')
  t.mock.timers.tick(1000)
  run.progress(id, batch)
  const signal = new Date().toISOString()
  t.mock.timers.tick(600_000)
  const [stats] = summarize(events)
  assert.equal(stats.posts, 2)
  assert.equal(stats.dispatches, 1)
  assert.equal(stats.roster[1].lastActiveAt, signal)
  assert.equal(stats.roster[1].latestProgress, 'Running tests')
  assert.equal(stats.roster[1].lastProgressAt, report.createdAt)
  assert.ok(stats.roster[1].lastHeartbeatAt > signal)
  assert.equal(stats.roster[0].lastHeartbeatAt, stats.roster[1].lastHeartbeatAt)
  turn.resolve('done')
  await tick()
})

test('delegation counts pending work and ends coverage at the next switch or last observation in that activation', () => {
  const [first, second] = summarize(
    [
      { type: 'main.cover', role: 'developer', reason: 'No slot' },
      {
        type: 'member.queued',
        queueId: 'q',
        trigger: { kind: 'direct', postId: 'request', by: 'main', topic: '' },
      },
      { type: 'main.cover', role: 'editor' },
      { type: 'main.cover', role: 'leader' },
      { type: 'main.cover', role: 'editor', activationId: 'second' },
      {
        type: 'member.queued',
        queueId: 'a',
        trigger: { kind: 'heartbeat', postIds: ['request'] },
        activationId: 'second',
      },
      { type: 'playbook.closed', reason: 'exit' },
    ].map((e, i) => ({
      activationId: 'first',
      role: 'editor',
      id: String(i),
      time: new Date(i * 1000).toISOString(),
      ...e,
    })),
  )
  assert.equal(first.delegation.assignments, 1)
  assert.equal(first.delegation.coverCount, 2)
  assert.equal(first.delegation.coverMs, 3000)
  assert.deepEqual(
    first.delegation.covers.map((c) => [c.role, c.durationMs, c.reason]),
    [
      ['developer', 2000, 'No slot'],
      ['editor', 1000, undefined],
    ],
  )
  assert.equal(second.delegation.assignments, 0)
  assert.equal(second.delegation.subscriptions, 0)
  assert.equal(second.delegation.coverMs, 1000)
})

test('only unresolved pauses appear in the summary, isolated by activation', () => {
  const edge = { from: 'author', to: 'editor', postId: 'p', topic: 'draft', repetitions: 5, depth: 9 }
  const event = (type, loopId, activationId = 'one') => ({
    ...edge,
    type,
    loopId,
    activationId,
    time: '2026-01-01T00:00:00Z',
    id: type + loopId,
  })
  const [first, second] = summarize([
    event('loop.warning', 'warning'),
    event('loop.paused', 'a'),
    event('loop.paused', 'b'),
    event('loop.paused', 'a', 'two'),
    event('loop.resumed', 'a'),
    event('loop.stopped', 'b'),
  ])
  assert.deepEqual(first.loops, [])
  assert.deepEqual(second.loops, [{ id: 'a', ...edge }])
})

test('goal history replays creation times and completion without disclosing omitted text', async (t) => {
  await fixture(t)
  const playbook = await loadPlaybook({
    source: 'project',
    name: 'patch-review',
    directory: 'examples/patch-review',
  })
  const full = journal('codex', 'full', 'full')
  const metadata = journal('codex', 'metadata', 'metadata')
  const run = new PlaybookRun(playbook, 'shared initial goal', {
    observe(e) {
      full.record(e)
      metadata.record(e)
    },
    runners: new RunnerRegistry(() => ({ run: async () => 'done' })),
    notify() {},
    log() {},
  })
  const entry = run.board.addGoal('main', 'updated goal')
  run.board.completeGoal('main', run.board.goals('main')[0])
  run.cover('developer', 'Backend unavailable secret=private')
  const post = run.progress('main', undefined, 'shared progress')
  run.close()
  await Promise.all([full.flush(), metadata.flush()])
  const { events } = await readEvents('codex', 'full')
  const [stats] = summarize(events)
  assert.deepEqual(stats.goals, [entry])
  assert.equal(stats.roster[0].role, 'developer')
  assert.equal(stats.delegation.covers[0].reason, 'Backend unavailable secret=[redacted]')
  assert.equal(stats.roster[0].latestProgress, 'shared progress')
  assert.equal(stats.roster[0].lastProgressAt, post.createdAt)
  const { events: omitted } = await readEvents('codex', 'metadata')
  assert.doesNotMatch(
    JSON.stringify(omitted),
    /shared initial goal|updated goal|shared progress|Backend unavailable|"input"/,
  )
  const [summary] = summarize(omitted)
  assert.deepEqual(JSON.parse(JSON.stringify(summary.goals)), [{ createdAt: entry.createdAt }])
  assert.equal(summary.posts, 1)
  assert.equal(summary.roster[0].latestProgress, undefined)
  assert.equal(summary.roster[0].lastProgressAt, post.createdAt)
  assert.equal(summary.dispatches, 0)
  assert.equal(summary.delegation.coverCount, 1)
  assert.equal(summary.delegation.covers[0].reason, undefined)
  assert.deepEqual(summarize([events[0]])[0].goals, [])
})

test('human prompts mask complete credential values before the journal writes them', async (t) => {
  const root = await fixture(t)
  const event = { type: 'user.input', activationId: 'first', time: new Date().toISOString(), id: 'a' }
  const ordinary = 'Check token_count=3, notasecret=example and password_policy: strict. 继续。'
  const input = [
    ordinary,
    'export OPENAI_API_KEY=PRIVATE AWS_SECRET_ACCESS_KEY=PRIVATE',
    'DB_PASSWORD=PRIVATE; GITHUB_TOKEN=PRIVATE, CLIENT_SECRET=PRIVATE',
    'access_token: Bearer PRIVATE, refreshToken=bEaReR PRIVATE',
    String.raw`{"api-key":"first\" PRIVATE", "db_password":'first\' PRIVATE'}`,
    'password="first\nPRIVATE" done',
    'token=\nDB_PASSWORD=first\\ PRIVATE done',
    'token=\nGITHUB_TOKEN=Bearer PRIVATE',
    'token=first&PRIVATE&password="second PRIVATE"',
    'token:\n"password": "PRIVATE"',
    "secret= 'api_key': 'first PRIVATE'",
    'token:\n{"password": "PRIVATE", "user": "public"}',
    'token=[{"password": "PRIVATE"}]',
    'DB_PASSWORD=abc,PRIVATE done',
    'DB_PASSWORD=abc;PRIVATE,token="second PRIVATE"',
    'password=,PRIVATE;secret=;PRIVATE',
    'token=PRIVATE_TOKEN=value password="token=abc PRIVATE" done',
    'password= "token\'=abc PRIVATE"',
  ].join('\n')
  for (const mode of ['off', 'metadata', 'full']) {
    const log = journal('codex', mode, mode)
    log.record({ ...event, input })
    await log.flush()
  }
  assert.deepEqual((await sessions('codex')).map((x) => x.session).sort(), ['full', 'metadata'])
  assert.deepEqual((await readEvents('codex', 'metadata')).events, [event])
  assert.doesNotMatch(await readFile(join(root, 'full/events.jsonl'), 'utf8'), /PRIVATE/)
  assert.equal(
    (await readEvents('codex', 'full')).events[0].input,
    [
      ordinary,
      'export OPENAI_API_KEY=[redacted] AWS_SECRET_ACCESS_KEY=[redacted]',
      'DB_PASSWORD=[redacted]; GITHUB_TOKEN=[redacted], CLIENT_SECRET=[redacted]',
      'access_token: [redacted], refreshToken=[redacted]',
      '{"api-key":[redacted], "db_password":[redacted]}',
      'password=[redacted] done',
      'token=\nDB_PASSWORD=[redacted] done',
      'token=\nGITHUB_TOKEN=[redacted]',
      'token=[redacted]&password=[redacted]',
      'token:\n"password": [redacted]',
      "secret= 'api_key': [redacted]",
      'token:\n{"password": [redacted], "user": "public"}',
      'token=[{"password": [redacted]}]',
      'DB_PASSWORD=[redacted] done',
      'DB_PASSWORD=[redacted],token=[redacted]',
      'password=[redacted];secret=[redacted]',
      'token=[redacted] password=[redacted] done',
      'password= [redacted]',
    ].join('\n'),
  )
})

test('recording is private, tolerates an incomplete UTF-8 tail and isolates sessions', async (t) => {
  const root = await fixture(t)
  const event = {
    type: 'board.published',
    activationId: 'first',
    time: new Date().toISOString(),
    role: 'main',
    id: 'a',
    kind: 'message',
    topic: 'requests.recorded',
    postId: 'p',
    subscribers: [],
    input: { content: '消息', apiKey: 'private', extra: 'Bearer abc tw-abcABC.' + 'b'.repeat(36) },
  }
  for (const mode of ['off', 'metadata', 'full']) {
    const log = journal('codex', mode, mode)
    log.record(event)
    await log.flush()
  }
  assert.deepEqual((await sessions('codex')).map((x) => x.session).sort(), ['full', 'metadata'])
  assert.equal((await readEvents('codex', 'metadata')).events[0].input, undefined)
  const path = join(root, 'full/events.jsonl')
  const saved = await readFile(path)
  assert.doesNotMatch(saved.toString(), /private|Bearer abc|tw-abcABC/)
  const cut = saved.indexOf('消息') + 1
  await appendFile(path, saved.subarray(0, cut))
  const partial = await readEvents('codex', 'full')
  assert.equal(partial.events.length, 1)
  await appendFile(path, saved.subarray(cut))
  await appendFile(path, 'corrupt\n')
  const rest = await readEvents('codex', 'full', partial.offset)
  assert.equal(rest.events[0].input.content, '消息')
  assert.equal(rest.skipped, 1)
  await assert.rejects(readEvents('codex', '../other'), /Invalid session/)
})

test('an unavailable observer cannot stop a member or hide a failed batch', async (t) => {
  await fixture(t)
  const playbook = await loadPlaybook({
    source: 'project',
    name: 'patch-review',
    directory: 'examples/patch-review',
  })
  const events = []
  const run = new PlaybookRun(playbook, 'Goal', {
    observe: (e) => {
      if (e.type === 'member.queued') throw new Error('write failed')
      events.push(e)
    },
    runners: new RunnerRegistry(() => ({
      async run() {
        throw new Error('member failed')
      },
    })),
    notify() {},
    log() {},
  })
  run.sendMessage('main', { content: 'test', receivers: ['developer'] }).receivers[0]
  await tick()
  run.close()
  const [stats] = summarize(events)
  assert.equal(stats.batches[0].outcome, 'failed')
  assert.equal(stats.bySource.unknown, 1)
  assert.match(run.status().members[1].failure, /member failed/)
})
