import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { loadTeam, TeamRun, journal, summarize, sessions, readEvents } from '../dist/index.js'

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

test('fan-in retains both causes, queue evidence survives budget exhaustion and close', async (t) => {
  const root = await fixture(t)
  const team = await loadTeam({
    source: 'project',
    name: 'patch-review',
    directory: 'examples/patch-review',
  })
  const log = journal('codex', 'session', 'full')
  const run = new TeamRun(
    team,
    'Goal',
    {
      observe: log.record,
      run: async (role) => {
        run.received(role.id)
        return 'done'
      },
      notify() {},
      log() {},
    },
    2,
  )
  run.delegate('developer', 'start', 'developer')
  await tick()
  const submit = (text) => run.board.publish('developer', 'submit-change', { text })
  assert.throws(() => submit(''))
  const posts = [submit('a'), submit('b')]
  await tick()
  run.board.read('reviewer', posts[0].id)
  run.board.list('reviewer', undefined, undefined, 'b')
  run.delegate('developer', 'next', 'developer')
  await tick()
  assert.equal(run.status().paused, true)
  run.close()
  await log.flush()
  const { events, skipped } = await readEvents('codex', 'session')
  assert.equal(skipped, 0)
  const [stats] = summarize(events)
  assert.equal(stats.closed, 'exit')
  assert.equal(stats.posts, 2)
  assert.equal(stats.dispatches, 2)
  assert.equal(stats.bySource.subscription, 1)
  assert.equal(stats.queued, 1)
  assert.equal(stats.paused, true)
  assert.equal(stats.remaining, 0)
  assert.deepEqual(
    stats.batches[1].triggers.map((t) => t.postId),
    posts.map((p) => p.id),
  )
  assert.deepEqual(
    events.filter((e) => e.type === 'board.read').map((e) => e.via),
    ['read', 'search'],
  )
  assert.equal(events.filter((e) => e.type === 'budget.exhausted').length, 1)
  assert.equal((await stat(join(root, 'session/events.jsonl'))).mode & 0o777, 0o600)
})

test('live and recorded rosters follow actual membership across receipts and recovery', async (t) => {
  const team = await loadTeam({
    source: 'project',
    name: 'patch-review',
    directory: 'examples/patch-review',
  })
  t.mock.timers.enable({ apis: ['Date'] })
  const events = []
  let turn = Promise.withResolvers()
  const run = new TeamRun(team, 'Goal', {
    observe: (e) => events.push(e),
    run: () => turn.promise,
    notify() {},
    log() {},
  })
  t.after(() => run.close())
  const check = () => {
    const members = run.board.members('leader')
    const [legacy] = summarize(events.filter((e) => !e.type.startsWith('board.')))
    assert.deepEqual(legacy.roster, members)
    assert.equal(legacy.goalsUpdatedAt, undefined)
    return members
  }
  const api = run.delegate('developer', 'test', 'api')
  run.delegate('developer', 'review', 'developer')
  await tick()
  assert.deepEqual(check(), [])
  run.bound(api, 'test', 'first')
  const [joined] = check()
  assert.equal(joined.id, api)
  assert.equal(joined.role, 'developer')
  assert.equal(joined.state, 'dispatched')
  assert.equal(joined.lastWakeAt, undefined)
  t.mock.timers.tick(10)
  run.received(api)
  run.received('developer')
  const [apiMember, developer] = check()
  assert.equal(developer.id, 'developer')
  assert.equal(developer.lastWakeAt, developer.joinedAt)
  assert.equal(apiMember.state, 'working')
  assert.ok(apiMember.lastWakeAt > joined.joinedAt)
  t.mock.timers.tick(10)
  run.received(api)
  run.fault(api, 'disconnected')
  turn.resolve('done')
  await tick()
  assert.equal(check()[0].state, 'faulted')
  run.recover(api, run.status().members.find((m) => m.id === api).fault.id)
  run.bound(api, 'test', 'replacement')
  assert.deepEqual(check()[0], { ...apiMember, state: 'idle' })
  turn = Promise.withResolvers()
  run.delegate('developer', 'follow-up', 'api')
  assert.equal(check()[0].state, 'queued')
  await tick()
  assert.equal(check()[0].lastWakeAt, apiMember.lastWakeAt)
  run.received(api)
  turn.resolve('done')
  await tick()
  const final = check()[0]
  assert.equal(final.joinedAt, joined.joinedAt)
  assert.ok(final.lastWakeAt > apiMember.lastWakeAt)
  assert.equal(final.state, 'idle')
  assert.deepEqual(run.board.members(api), check())
})

test('goal snapshots distinguish cleared, omitted and unrecorded content', async (t) => {
  await fixture(t)
  const team = await loadTeam({
    source: 'project',
    name: 'patch-review',
    directory: 'examples/patch-review',
  })
  const full = journal('codex', 'full', 'full')
  const metadata = journal('codex', 'metadata', 'metadata')
  const run = new TeamRun(team, 'shared initial goal', {
    observe(e) {
      full.record(e)
      metadata.record(e)
    },
    run: async () => 'done',
    notify() {},
    log() {},
  })
  run.board.updateGoals('leader', ['updated goal'])
  run.board.updateGoals('leader', [])
  run.close()
  await Promise.all([full.flush(), metadata.flush()])
  const { events } = await readEvents('codex', 'full')
  const updates = events.filter((e) => e.type === 'board.goals')
  assert.deepEqual(
    updates.map((e) => e.input),
    [['shared initial goal'], ['updated goal'], []],
  )
  assert.deepEqual(summarize(events)[0].goals, [])
  const { events: omitted } = await readEvents('codex', 'metadata')
  assert.doesNotMatch(JSON.stringify(omitted), /shared initial goal|updated goal|"input"/)
  const [summary] = summarize(omitted)
  assert.equal(summary.goals, undefined)
  assert.equal(summary.goalsUpdatedAt, updates.at(-1).time)
  assert.equal(summary.posts, 0)
  assert.equal(summary.dispatches, 0)
  assert.equal(summarize([events[0]])[0].goalsUpdatedAt, undefined)
})

test('recording is private, tolerates an incomplete UTF-8 tail and isolates sessions', async (t) => {
  const root = await fixture(t)
  const event = {
    type: 'board.published',
    activationId: 'first',
    time: new Date().toISOString(),
    role: 'leader',
    id: 'a',
    topic: 'requests.recorded',
    postId: 'p',
    subscribers: [],
    input: { text: '消息', apiKey: 'private', extra: 'Bearer abc tw-abcABC.' + 'b'.repeat(36) },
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
  assert.equal(rest.events[0].input.text, '消息')
  assert.equal(rest.skipped, 1)
  await assert.rejects(readEvents('codex', '../other'), /Invalid session/)
})

test('an unavailable observer cannot stop a member or hide a failed batch', async (t) => {
  await fixture(t)
  const team = await loadTeam({
    source: 'project',
    name: 'patch-review',
    directory: 'examples/patch-review',
  })
  const events = []
  const run = new TeamRun(team, 'Goal', {
    observe: (e) => {
      if (e.type === 'member.queued') throw new Error('write failed')
      events.push(e)
    },
    run: async () => {
      throw new Error('member failed')
    },
    notify() {},
    log() {},
  })
  run.delegate('developer', 'test', 'developer')
  await tick()
  run.close()
  const [stats] = summarize(events)
  assert.equal(stats.batches[0].outcome, 'failed')
  assert.equal(stats.bySource.unknown, 1)
  assert.match(run.status().members[0].failure, /member failed/)
})
