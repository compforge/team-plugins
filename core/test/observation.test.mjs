import { ScriptedClients } from './clients.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import {
  MainClient,
  loadPlaybook,
  BoardBinding,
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
  new BoardBinding(playbook, 'Check dates', {
    observe: log.record,
    main: new MainClient(() => {}),
    log() {},
  }).close()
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
  const run = new BoardBinding(playbook, 'Goal', {
    observe: log.record,
    clients: new ScriptedClients(({ spec: { role } }) => ({
      async close() {},
      async run() {
        return 'done'
      },
    })),
    main: new MainClient(() => {}),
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
  assert.equal(stats.deliveries.length, 4)
  assert.equal(stats.bySource.subscription, 2)
  assert.equal(stats.delegation.assignments, 2)
  assert.equal(stats.delegation.subscriptions, 2)
  assert.equal(stats.queued, 0)
  assert.deepEqual(
    stats.deliveries.slice(1, 3).map((d) => d.trigger.postId),
    posts.map((p) => p.id),
  )
  assert.deepEqual(
    events.filter((e) => e.type === 'board.read').map((e) => e.via),
    ['read', 'search'],
  )
  assert.equal((await stat(join(root, 'session/events.jsonl'))).mode & 0o777, 0o600)
})

test('live and recorded rosters follow actual membership across receipts and later work', async (t) => {
  const playbook = await loadPlaybook({
    source: 'project',
    name: 'patch-review',
    directory: 'examples/patch-review',
  })
  t.mock.timers.enable({ apis: ['Date'] })
  const events = []
  let turn = Promise.withResolvers()
  const run = new BoardBinding(playbook, 'Goal', {
    observe: (e) => events.push(e),
    clients: new ScriptedClients(() => ({ async close() {}, run: () => turn.promise })),
    main: new MainClient(() => {}),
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
  run.sendMessage('main', { content: 'review', receivers: ['developer@ui'] }).receivers[0]
  await tick()
  const [first, second] = check()
  assert.equal(first.phase, 'running')
  assert.equal(first.joinedAt, first.lastDeliveryAt)
  assert.equal(second.phase, 'running')
  turn.resolve('done')
  await tick()
  assert.equal(check()[0].phase, 'idle')
  t.mock.timers.tick(1000)
  turn = Promise.withResolvers()
  run.sendMessage('main', { receivers: [api], content: 'more' })
  await tick()
  assert.ok(check()[0].lastDeliveryAt > first.lastDeliveryAt)
  assert.equal(check()[0].joinedAt, first.joinedAt)
  turn.resolve('done')
  await tick()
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
  let activity
  const turn = Promise.withResolvers()
  const run = new BoardBinding(playbook, 'Goal', {
    observe: (event) => events.push(event),
    clients: new ScriptedClients(() => ({
      async close() {},
      run: (input) => {
        activity = input.activity
        return turn.promise
      },
    })),
    main: new MainClient(() => {}),
    log() {},
  })
  t.after(() => run.close())
  const id = run.sendMessage('main', { content: 'test', receivers: ['developer@api'] }).receivers[0]
  await tick()
  const report = run.sendMessage(id, { kind: 'progress', content: 'Running tests' })
  t.mock.timers.tick(1000)
  activity('tool', 'read')
  const signal = new Date().toISOString()
  const state = () => run.status().members[1]
  const responsive = () => state().conditions.find((c) => c.type === 'Responsive')
  const initial = responsive()
  assert.equal(initial.status, 'True')
  assert.equal(initial.lastTransitionTime, signal)
  assert.ok(state().busySince)
  t.mock.timers.tick(1000)
  activity('tool', 'read')
  assert.equal(state().activity.startedAt, signal)
  assert.equal(state().lastActivityAt, new Date().toISOString())
  assert.deepEqual(responsive(), initial)
  assert.equal(events.filter((e) => e.type === 'member.activity').length, 1)
  t.mock.timers.tick(630_000)
  assert.equal(responsive().status, 'Unknown')
  assert.equal(responsive().reason, 'NoRecentActivity')
  assert.equal(state().phase, 'running')
  const [stats] = summarize(events)
  assert.equal(stats.posts, 2)
  assert.equal(stats.deliveries.length, 1)
  assert.equal(stats.roster[1].lastActivityAt, signal)
  assert.equal(stats.roster[1].progress.content, 'Running tests')
  assert.equal(stats.roster[1].progress.reportedAt, report.createdAt)
  assert.ok(stats.roster[1].lastReminderAt > signal)
  assert.equal(stats.roster[0].lastReminderAt, stats.roster[1].lastReminderAt)
  assert.deepEqual(stats.roster[1].conditions, state().conditions)
  activity('model')
  assert.equal(responsive().status, 'True')
  assert.equal(state().activity.kind, 'model')
  assert.equal(state().progress.reportedAt, report.createdAt)
  turn.resolve('done')
  await tick()
  assert.equal(state().activity, undefined)
  assert.equal(state().busySince, undefined)
  assert.equal(responsive().reason, 'Idle')
  assert.deepEqual(state().conditions, summarize(events)[0].roster[1].conditions)
})

test('delegation counts pending work without counting heartbeat reminders', () => {
  const [first, second] = summarize(
    [
      {
        type: 'member.queued',
        deliveryId: 'q',
        trigger: { kind: 'direct', postId: 'request', by: 'main', topic: '' },
      },
      {
        type: 'member.queued',
        deliveryId: 'a',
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
  assert.equal(second.delegation.assignments, 0)
  assert.equal(second.delegation.subscriptions, 0)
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
  const run = new BoardBinding(playbook, 'shared initial goal', {
    observe(e) {
      full.record(e)
      metadata.record(e)
    },
    clients: new ScriptedClients(() => ({ async close() {}, run: async () => 'done' })),
    main: new MainClient(() => {}),
    log() {},
  })
  const added = run.board.upsertGoal('main', 'another goal')
  const entry = run.board.upsertGoal('main', 'updated goal', added.id)
  run.board.completeGoal('main', run.board.goals('main')[0].id)
  const post = run.sendMessage('main', {
    kind: 'progress',
    where: 'shared/file',
    task: 'shared-task',
    content: 'shared progress',
  })
  run.close()
  await Promise.all([full.flush(), metadata.flush()])
  const { events } = await readEvents('codex', 'full')
  const [stats] = summarize(events)
  assert.deepEqual(stats.goals, [entry])
  assert.equal(stats.roster[0].role, 'leader')
  assert.deepEqual(stats.roster[0].progress, {
    messageId: post.id,
    reportedAt: post.createdAt,
    task: 'shared-task',
    where: 'shared/file',
    content: 'shared progress',
  })
  const { events: omitted } = await readEvents('codex', 'metadata')
  assert.doesNotMatch(
    JSON.stringify(omitted),
    /shared initial goal|updated goal|shared progress|shared-task|shared\/file|"input"/,
  )
  const [summary] = summarize(omitted)
  assert.deepEqual(JSON.parse(JSON.stringify(summary.goals)), [
    { id: entry.id, playbook: entry.playbook, createdAt: entry.createdAt, updatedAt: entry.updatedAt },
  ])
  assert.equal(summary.posts, 1)
  assert.deepEqual(summary.roster[0].progress, { messageId: post.id, reportedAt: post.createdAt })
  assert.equal(summary.deliveries.length, 0)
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

test('an unavailable observer cannot stop a member or hide a failed message', async (t) => {
  await fixture(t)
  const playbook = await loadPlaybook({
    source: 'project',
    name: 'patch-review',
    directory: 'examples/patch-review',
  })
  const events = []
  const run = new BoardBinding(playbook, 'Goal', {
    observe: (e) => {
      if (e.type === 'member.queued') throw new Error('write failed')
      events.push(e)
    },
    clients: new ScriptedClients(() => ({
      async close() {},
      async run() {
        throw new Error('member failed')
      },
    })),
    main: new MainClient(() => {}),
    log() {},
  })
  run.sendMessage('main', { content: 'test', receivers: ['developer'] }).receivers[0]
  await tick()
  run.close()
  const [stats] = summarize(events)
  assert.equal(stats.roles.find((r) => r.id === 'developer').failed, 1)
  assert.match(run.status().members[1].failure, /member failed/)
})
