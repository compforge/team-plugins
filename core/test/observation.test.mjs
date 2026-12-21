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
    1,
  )
  const submit = (text) => run.board.publish('developer', 'submit-change', { text })
  assert.throws(() => submit(''))
  const posts = [submit('a'), submit('b')]
  await tick()
  run.board.read('reviewer', posts[0].id)
  run.board.list('reviewer', undefined, undefined, 'b')
  run.delegate('developer', 'next')
  await tick()
  assert.equal(run.status().paused, true)
  run.close()
  await log.flush()
  const { events, skipped } = await readEvents('codex', 'session')
  assert.equal(skipped, 0)
  const [stats] = summarize(events)
  assert.equal(stats.closed, 'exit')
  assert.equal(stats.posts, 2)
  assert.equal(stats.dispatches, 1)
  assert.equal(stats.bySource.subscription, 1)
  assert.equal(stats.queued, 1)
  assert.equal(stats.paused, true)
  assert.equal(stats.remaining, 0)
  assert.deepEqual(
    stats.batches[0].triggers.map((t) => t.postId),
    posts.map((p) => p.id),
  )
  assert.deepEqual(
    events.filter((e) => e.type === 'board.read').map((e) => e.via),
    ['read', 'search'],
  )
  assert.equal(events.filter((e) => e.type === 'budget.exhausted').length, 1)
  assert.equal((await stat(join(root, 'session/events.jsonl'))).mode & 0o777, 0o600)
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
  run.delegate('developer', 'test')
  await tick()
  run.close()
  const [stats] = summarize(events)
  assert.equal(stats.batches[0].outcome, 'failed')
  assert.equal(stats.bySource.unknown, 1)
  assert.match(run.status().members[0].failure, /member failed/)
})
