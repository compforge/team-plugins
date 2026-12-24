import { ClientRegistry } from '../dist/index.js'
import { ScriptedClients } from './clients.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import {
  MainClient,
  loadPlaybook,
  BoardBinding,
  guidance,
  summarize,
  ExecutionUnconfirmed,
} from '../dist/index.js'

async function team(t, work = async () => 'ok', configure = () => {}, steer) {
  const playbook = await loadPlaybook({
    name: 'patch-review',
    source: 'project',
    directory: 'examples/patch-review',
  })
  configure(playbook)
  const calls = [],
    notices = [],
    events = []
  const run = new BoardBinding(playbook, 'ship', {
    clients: new ScriptedClients(({ metadata: { id } }) => ({
      async close() {},
      steer,
      async run({ input }) {
        calls.push({ id, input })
        return work(id, input)
      },
    })),
    main: new MainClient(({ input }) => notices.push(input)),
    observe: (e) => events.push(e),
    log() {},
  })
  t.after(() => run.close())
  return { run, calls, playbook, events, notices }
}

test('one immutable publication feeds direct and watch deliveries without freezing caller input', async (t) => {
  const { run, calls, events } = await team(t)
  const input = { receivers: ['developer', 'developer'], topic: 'changes.ready', content: 'patch A' }
  const post = run.sendMessage('main', input)
  input.receivers.push('main')
  input.content = 'patch B'
  assert.equal(post.sender, 'main')
  assert.ok(!('senderRole' in post))
  assert.ok(!('role' in post))
  assert.equal(post.content, 'patch A')
  assert.deepEqual(post.receivers, ['developer'])
  assert.throws(() => post.receivers.push('main'), TypeError)
  const recorded = events.find((e) => e.type === 'board.published')
  assert.deepEqual(recorded.input, post)
  assert.deepEqual(recorded.subscribers, ['developer', 'reviewer'])
  const stored = run.readMessage('main', post.id)
  assert.deepEqual(stored, post)
  assert.ok(Object.isFrozen(stored) && Object.isFrozen(stored.receivers))
  await tick()
  assert.deepEqual(
    calls.map(({ id }) => id),
    ['developer', 'reviewer'],
  )
  for (const { input } of calls) assert.deepEqual(JSON.parse(input), post)
})

test('messages share context across roles and coalesce direct and exact watches', async (t) => {
  const { run, calls, playbook, notices } = await team(t, undefined, (p) => {
    p.roles.get('developer').watch = []
  })
  assert.equal(playbook.spec, '0.4')
  assert.doesNotMatch(guidance({ run, id: 'main' }, ''), /playbook_delegate|board_list/)
  const sent = run.sendMessage('main', {
    content: 'implement',
    receivers: ['developer@api', 'developer@api', 'reviewer@one'],
    topic: 'changes.ready',
    task: 'csv',
  })
  await tick()
  assert.deepEqual(
    calls.map((c) => c.id),
    ['developer@api', 'reviewer@one'],
  )
  for (const { input } of calls) assert.deepEqual(JSON.parse(input), sent)
  assert.deepEqual(sent.receivers, ['developer@api', 'reviewer@one'])
  const note = run.sendMessage('main', {
    content: 'share only',
    topic: 'changes.ready.extra',
    kind: 'progress',
  })
  assert.equal(run.readMessage('developer@api', note.id).content, 'share only')
  const reply = run.sendMessage('developer@api', { content: 'question', replyTo: sent.id })
  assert.equal(run.readMessage('reviewer@one', sent.id).topic, 'changes.ready')
  assert.deepEqual(
    run.board.list('main', { topic: 'changes.ready' }).messages.map((m) => m.id),
    [sent.id],
  )
  assert.equal(reply.task, 'csv')
  assert.deepEqual(reply.receivers, ['main'])
  await tick()
  assert.equal(calls.length, 2)
  assert.deepEqual(JSON.parse(notices.find((n) => n.includes(reply.id))), reply)
  assert.deepEqual(
    run.board.list('reviewer@one', { receiver: 'developer@api', task: 'csv' }).messages.map((m) => m.id),
    [sent.id],
  )
  assert.throws(() => run.board.upsertGoal('developer@api', 'replace'), /Leader/)
})

test('busy members keep every new message despite a concurrent read, then return to idle', async (t) => {
  const gate = Promise.withResolvers()
  const { run, calls } = await team(t, () => gate.promise)
  const first = run.sendMessage('main', { content: 'review', topic: 'changes.ready', task: 'one' })
  await tick()
  const second = run.sendMessage('main', { content: 'next', topic: 'changes.ready', task: 'one' })
  const third = run.sendMessage('main', { content: 'also', receivers: ['reviewer'], kind: 'progress' })
  run.readMessage('reviewer', second.id)
  assert.equal(run.status().members[1].pending, 2)
  assert.equal(calls.length, 1)
  gate.resolve('done')
  await tick()
  assert.deepEqual(
    calls.map((c) => JSON.parse(c.input)),
    [first, second, third],
  )
  assert.equal(run.board.members('main')[1].phase, 'idle')
})

test('invalid fanout is atomic and feedback follows the named task owner', async (t) => {
  const { run, calls, playbook } = await team(t)
  playbook.config.maxMembers = 3
  for (const receivers of [
    ['developer@api', 'unknown'],
    ['developer@api', 'developer@developer'],
    ['developer', 'reviewer', 'developer@a', 'developer@b'],
  ]) {
    assert.throws(() => run.sendMessage('main', { content: 'bad', receivers }))
  }
  assert.equal(run.status().members.length, 1)
  assert.equal(run.board.list('main').messages.length, 0)
  for (const name of ['ui', 'api'])
    run.sendMessage('main', { content: 'make', receivers: ['developer@' + name], task: name })
  run.sendMessage('main', { content: 'check', receivers: ['reviewer'] })
  await tick()
  run.sendMessage('reviewer', { content: 'fix', topic: 'reviews.changes_requested', task: 'api' })
  await tick()
  assert.equal(calls.length, 4)
  assert.equal(calls.at(-1).id, 'developer@api')
})

test('a peer can staff a role directly, but cannot expand it or partially reserve a fanout', async (t) => {
  const { run, calls, playbook, notices } = await team(t)
  const author = 'developer@api'
  run.sendMessage('main', { receivers: [author], content: 'make' })
  await tick()
  const ask = (...receivers) => run.sendMessage(author, { receivers, content: 'review' })
  assert.throws(() => ask('reviewer', 'missing'), /UNKNOWN_MEMBER/)
  assert.throws(() => ask('reviewer', 'reviewer@extra'), /UNKNOWN_MEMBER/)
  playbook.config.maxMembers = 1
  assert.throws(() => ask('reviewer'), /MEMBER_QUOTA_EXCEEDED/)
  playbook.config.maxMembers = 2
  playbook.roles.get('reviewer').config.maxMembers = 0
  assert.throws(() => ask('reviewer'), /MEMBER_QUOTA_EXCEEDED/)
  assert.equal(run.status().members.length, 2)
  assert.equal(run.board.list('main').messages.length, 1)
  await tick()
  const alerts = notices.join('\n')
  assert.match(alerts, /Post from developer@api was not published.*UNKNOWN_MEMBER.*missing/)
  assert.match(alerts, /MEMBER_QUOTA_EXCEEDED.*Playbook maxMembers=1/)
  assert.match(alerts, /MEMBER_QUOTA_EXCEEDED.*role reviewer reached maxMembers=0/)
  playbook.roles.get('reviewer').config.maxMembers = 1
  const first = ask('reviewer')
  const next = run.sendMessage(author, {
    receivers: ['reviewer'],
    topic: 'changes.ready',
    content: 'also check this',
  })
  await tick()
  assert.equal(run.status().members.length, 3)
  assert.deepEqual(
    calls.map((c) => c.id),
    [author, 'reviewer', 'reviewer'],
  )
  assert.deepEqual(
    calls.slice(1).map((c) => JSON.parse(c.input)),
    [first, next],
  )
  assert.throws(() => ask('reviewer@extra'), /UNKNOWN_MEMBER/)
})

test('role addresses reuse task owners, deduplicate and preserve replies to the short address', async (t) => {
  const { run, calls } = await team(t)
  run.sendMessage('main', { receivers: ['developer@ui', 'reviewer'], content: 'start' })
  run.sendMessage('main', { receivers: ['developer@api'], task: 'csv', content: 'export' })
  await tick()
  const post = run.sendMessage('reviewer', {
    receivers: ['developer', 'developer@api'],
    topic: 'reviews.changes_requested',
    task: 'csv',
    content: 'fix',
  })
  await tick()
  assert.deepEqual(post.receivers, ['developer@api'])
  assert.deepEqual(run.readMessage('main', post.id), post)
  assert.deepEqual(
    calls.filter((c) => c.input.includes(post.id)).map((c) => c.id),
    ['developer@api'],
  )
  assert.deepEqual(
    run.sendMessage('main', { receivers: ['developer'], content: 'fallback' }).receivers,
    ['developer@ui'],
  )
  assert.equal(run.status().members.length, 4)
  const question = run.sendMessage('reviewer', { kind: 'question', task: 'csv', content: 'ready?' })
  run.sendMessage('main', { receivers: ['reviewer@two'], task: 'csv', content: 'second check' })
  const answer = run.sendMessage('developer@api', {
    kind: 'answer',
    replyTo: question.id,
    content: 'yes',
  })
  assert.deepEqual(answer.receivers, ['reviewer'])
  const explicit = run.sendMessage('developer@api', {
    replyTo: question.id,
    receivers: ['reviewer'],
    content: 'confirm with the owner',
  })
  assert.deepEqual(explicit.receivers, ['reviewer@two'])
})

test('heartbeat never wakes idle members merely because they skipped read_messages', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] })
  const { run, calls } = await team(t, async (id) => {
    if (id === 'developer@failed') throw Error('interrupted')
  })
  const msg = run.sendMessage('main', {
    content: 'check',
    receivers: ['developer@failed', 'developer@missed', 'developer@done'],
  })
  await tick()
  run.readMessage('developer@done', msg.id)
  t.mock.timers.tick(600000)
  await tick()
  assert.equal(calls.length, 3)
  t.mock.timers.tick(3600000)
  await tick()
  assert.equal(calls.length, 3)
})

test('FIFO waits for admission only, even while a backend stays busy', async (t) => {
  const playbook = await loadPlaybook({
    name: 'patch-review',
    source: 'project',
    directory: 'examples/patch-review',
  })
  const calls = [],
    events = []
  const gate = Promise.withResolvers()
  const run = new BoardBinding(playbook, 'Goal', {
    main: new MainClient(() => {}),
    log() {},
    observe: (e) => events.push(e),
    clients: new ClientRegistry((member, observer) => ({
      async close() {},
      async run(input) {
        calls.push(['run', JSON.parse(input.input)])
        if (calls.length === 1) {
          observer.onBusy(input)
          await gate.promise
        }
      },
      async steer(input) {
        calls.push(['steer', JSON.parse(input.input)])
      },
    })),
  })
  t.after(() => run.close())
  const direct = (task, content) => run.sendMessage('main', { task, content, receivers: ['reviewer'] })
  const a = direct('a', 'first')
  const update = direct('a', 'correction')
  const other = direct('b', 'another task')
  const watch = run.sendMessage('main', { topic: 'changes.ready', task: 'a', content: 'watch only' })
  const missing = direct(undefined, 'no task')
  const more = direct('a', 'more')
  await tick()
  assert.deepEqual(calls, [['run', a]])
  assert.equal(run.status().members[1].pending, 6)
  gate.resolve()
  await tick()
  assert.deepEqual(calls, [
    ['run', a],
    ['steer', update],
    ['run', other],
    ['run', watch],
    ['run', missing],
    ['steer', more],
  ])
  const [stats] = summarize(events)
  assert.deepEqual(
    stats.deliveries.map((d) => d.trigger.postId),
    calls.map(([, m]) => m.id),
  )
  assert.equal(stats.busyIntervals.length, 1)
  assert.equal(run.status().members[1].pending, 0)
  assert.equal(run.busy, true)
})

test('queue consumption preserves arrival order across clock changes', async (t) => {
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  const { run, calls } = await team(t)
  const send = (content) => run.sendMessage('main', { receivers: ['developer'], content })
  const later = send('later')
  t.mock.timers.setTime(now - 1)
  const earlier = send('earlier')
  const snapshot = structuredClone(earlier)
  assert.throws(() => {
    earlier.content = 'modified by caller'
  }, TypeError)
  await tick()
  assert.deepEqual(
    calls.map((c) => JSON.parse(c.input)),
    [later, snapshot],
  )
})

test('single timestamp keeps queue order across a pending offer, declined task and unrelated work', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const work = Promise.withResolvers()
  const offer = Promise.withResolvers()
  const attempts = []
  const { run, calls } = await team(
    t,
    () => work.promise,
    undefined,
    async (input) => {
      const post = JSON.parse(input)
      attempts.push(post)
      return post.task === 'a' ? offer.promise : true
    },
  )
  const direct = (task, content) => run.sendMessage('main', { receivers: ['developer'], task, content })
  const a = direct('a', 'first')
  await tick()
  const first = direct('a', 'first correction')
  const unrelated = direct('c', 'new task')
  const second = direct('a', 'second correction')
  assert.equal(first.createdAt, second.createdAt)
  await tick()
  assert.deepEqual(attempts, [first])
  assert.equal(run.status().members[1].pending, 0)
  offer.resolve(false)
  await tick()
  assert.deepEqual(attempts, [first])
  work.resolve('ok')
  await tick()
  assert.deepEqual(
    calls.map((c) => JSON.parse(c.input)),
    [a, first, unrelated, second],
  )
})

test('steered replies keep flowing after a loop advisory, including a fresh Leader intervention', async (t) => {
  const work = Promise.withResolvers()
  const { run, calls, events } = await team(
    t,
    () => work.promise,
    undefined,
    async () => true,
  )
  run.sendMessage('main', { receivers: ['developer', 'reviewer'], content: 'start', task: 'x' })
  await tick()
  for (let i = 0; i < 25; i++) {
    const [sender, to] = i % 2 ? ['reviewer', 'developer'] : ['developer', 'reviewer']
    run.sendMessage(sender, { receivers: [to], content: 'correction', task: 'x' })
    await tick()
  }
  run.sendMessage('main', { receivers: ['developer'], task: 'x', content: 'continue' })
  await tick()
  const report = run.sendMessage('developer', { receivers: ['main'], task: 'x', content: 'done' })
  await tick()
  assert.equal(events.filter((e) => e.type === 'member.steered').length, 26)
  assert.equal(events.filter((e) => e.type === 'controller.triggered' && e.source === 'loop').length, 1)
  assert.ok(
    events.some(
      (e) => e.type === 'member.queued' && e.role === 'main' && e.trigger.postId === report.id,
    ),
  )
  work.resolve('done')
  await tick()
  assert.equal(calls.length, 2)
})

test('a reply sent before steer returns cannot stop subsequent deliveries', async (t) => {
  const work = Promise.withResolvers()
  let deliveries = 0
  const { run, events } = await team(
    t,
    () => work.promise,
    undefined,
    async (input) => {
      const post = JSON.parse(input)
      // Bound the simulated exchange at thirty inputs.
      if (++deliveries < 30)
        run.sendMessage(post.receivers[0], {
          receivers: [post.sender],
          task: post.task,
          content: 'correction',
        })
      await tick()
      return true
    },
  )
  run.sendMessage('main', { receivers: ['developer', 'reviewer'], task: 'x', content: 'start' })
  await tick()
  run.sendMessage('developer', { receivers: ['reviewer'], task: 'x', content: 'correction' })
  for (let i = 0; i < 30; i++) await tick()
  work.resolve('done')
  await tick()
  assert.equal(deliveries, 30)
  assert.equal(events.filter((e) => e.type === 'controller.triggered' && e.source === 'loop').length, 1)
})

for (const outcome of ['accepted', 'declined', 'unknown', 'unconfirmed']) {
  test('steer settlement races with a completed run: ' + outcome, async (t) => {
    const work = Promise.withResolvers()
    const offer = Promise.withResolvers()
    let attempts = 0
    const { run, calls, notices, events } = await team(
      t,
      () => work.promise,
      undefined,
      () => {
        attempts++
        return offer.promise
      },
    )
    const send = (content) => run.sendMessage('main', { receivers: ['developer'], task: 'a', content })
    send('initial')
    await tick()
    const first = send('delta')
    const second = send('later')
    await tick()
    assert.equal(attempts, 1)
    if (outcome === 'unconfirmed') work.reject(new ExecutionUnconfirmed('stalled'))
    else work.resolve('ok')
    await tick()
    assert.equal(run.busy, true)
    assert.equal(calls.length, 1)
    if (outcome === 'unknown' || outcome === 'unconfirmed') offer.reject(Error('sensitive'))
    else offer.resolve(outcome === 'accepted')
    await tick()
    assert.equal(attempts, outcome === 'declined' ? 2 : 1)
    if (outcome === 'unconfirmed') {
      assert.equal(run.status().members[1].phase, 'faulted')
      assert.equal(run.status().members[1].pending, 0)
      assert.ok(notices.some((n) => n.includes(second.id)))
      assert.equal(calls.length, 1)
      return
    }
    assert.deepEqual(
      calls.slice(1).map((c) => JSON.parse(c.input)),
      outcome === 'declined' ? [first, second] : [second],
    )
    if (outcome === 'unknown') {
      assert.ok(notices.some((n) => n.includes(first.id) && n.includes('uncertain')))
      assert.doesNotMatch(JSON.stringify([events, notices]), /sensitive/)
    }
  })
}

test('watches work without publishers and reject ambiguous or malformed declarations', async (t) => {
  const { mkdtemp, writeFile, mkdir, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const directory = await mkdtemp(join(tmpdir(), 'tw-watch-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await mkdir(join(directory, 'roles', 'reader'), { recursive: true })
  await writeFile(
    join(directory, 'PLAYBOOK.md'),
    '---\nspec: "0.4"\nname: news\ndescription: news\nroles: [reader]\n---\nShare news.',
  )
  const definition = async (header) => {
    await writeFile(
      join(directory, 'roles', 'reader', 'ROLE.md'),
      '---\ndescription: read\n' + header + '\n---\nRead news.',
    )
    return loadPlaybook({ name: 'news', directory, source: 'project' })
  }
  const pb = await definition('watch: [news]')
  assert.deepEqual(pb.roles.get('reader').watch, ['news'])
  for (const header of ['watch: news', 'watch: [news, news]', 'watch: [" "]'])
    await assert.rejects(definition(header), /watch/)
  await assert.rejects(definition('subscribe: [news.new]'), /subscribe/)
})

test('an explicit member request and a different watched role both run, with no self wake', async (t) => {
  const { run, calls } = await team(t)
  run.sendMessage('main', { receivers: ['developer'], content: 'work' })
  await tick()
  run.sendMessage('developer', { receivers: ['developer'], content: 'revision', topic: 'changes.ready' })
  await tick()
  assert.deepEqual(
    calls.map((c) => c.id),
    ['developer', 'reviewer'],
  )
  run.sendMessage('main', { receivers: ['developer'], content: 'more', topic: 'changes.ready' })
  await tick()
  assert.deepEqual(
    calls.map((c) => c.id),
    ['developer', 'reviewer', 'developer', 'reviewer'],
  )
})

test('a Leader decision resets only the addressed pair on that task', async (t) => {
  const { run, events } = await team(t)
  const peers = ['developer', 'reviewer']
  run.sendMessage('main', { receivers: peers, task: 'x', content: 'begin' })
  await tick()
  const exchange = (task) => {
    for (let i = 0; i < 8; i++)
      run.sendMessage(peers[i % 2], { receivers: [peers[1 - (i % 2)]], task, content: 'follow up' })
  }
  exchange('x')
  exchange('y')
  await tick()
  run.sendMessage('main', { receivers: peers, task: 'x', content: 'decision' })
  exchange('x')
  exchange('y')
  await tick()
  const loops = events.filter((e) => e.source === 'loop' && e.type === 'controller.triggered')
  assert.equal(loops.length, 3)
  assert.equal(events.filter((e) => e.type === 'controller.suppressed' && e.source === 'loop').length, 1)
  assert.equal(
    events.filter((e) => e.type === 'member.queued' && e.trigger.kind === 'direct').length,
    36,
  )
})

test('message kinds describe shared content and answers reference a stored message', async (t) => {
  const { run, calls } = await team(t)
  const post = run.sendMessage('main', { content: 'background' })
  assert.equal(post.kind, 'message')
  const original = run.readMessage('main', post.id)
  assert.equal(original.content, 'background')
  assert.ok(!('input' in original))
  assert.ok(!('topic' in original))
  const invalid = { kind: 'answer', content: 'no', receivers: ['developer@api'] }
  assert.throws(() => run.sendMessage('main', invalid), /replyTo/)
  assert.throws(
    () => run.sendMessage('main', { ...invalid, replyTo: 'missing' }),
    /Unknown Board message/,
  )
  assert.equal(run.status().members.length, 1)
  assert.equal(run.board.list('main').messages.length, 1)
  const q = run.sendMessage('main', {
    kind: 'question',
    content: 'Which format?',
    task: 'export',
    receivers: ['developer@api'],
  })
  await tick()
  assert.equal(calls.length, 1)
  const answer = run.sendMessage('developer@api', { kind: 'answer', replyTo: q.id, content: 'CSV' })
  assert.deepEqual(answer.receivers, ['main'])
  assert.equal(answer.task, 'export')
  assert.equal(run.readMessage('main', answer.id).replyTo, q.id)
  for (const m of [q, answer])
    assert.deepEqual(
      run.board.list('main', { kind: m.kind }).messages.map((p) => p.id),
      [m.id],
    )
})

test('one member reuses a client across messages and closes it once', async (t) => {
  const playbook = await loadPlaybook({
    name: 'patch-review',
    source: 'project',
    directory: 'examples/patch-review',
  })
  const role = playbook.roles.get('developer')
  const gate = Promise.withResolvers()
  const members = []
  const turns = []
  const executions = []
  const closed = []
  const release = Promise.withResolvers()
  const clients = new ScriptedClients(() => ({
    async close() {},
    run: async () => {
      executions.push('native')
      return 'ok'
    },
  }))
  clients.register(role.identity, (member) => {
    members.push(member)
    return {
      async close() {
        closed.push(member.metadata.id)
        await release.promise
      },
      async run(turn) {
        turns.push(turn)
        executions.push(turn.deliveryId)
        if (turn === turns[0]) await gate.promise
        return 'ok'
      },
    }
  })
  const run = new BoardBinding(playbook, 'ship', {
    clients,
    main: new MainClient(() => {}),
    log() {},
  })
  t.after(() => run.close())
  const send = (content) => run.sendMessage('main', { content, receivers: ['developer@api'] })
  const first = send('first')
  await tick()
  const second = send('second')
  await tick()
  assert.equal(members.length, 1)
  assert.equal(turns.length, 1)
  gate.resolve()
  await tick()
  assert.equal(turns.length, 2)
  const [a, b] = turns
  assert.equal(members.length, 1)
  assert.equal(members[0].metadata.identity, 'patch-review/developer/api')
  assert.equal(members[0].spec.role, role)
  assert.ok(Object.isFrozen(members[0]))
  assert.ok(a.input.includes(first.id))
  assert.ok(!a.input.includes(second.id))
  assert.ok(!b.input.includes(first.id))
  assert.ok(a.signal instanceof AbortSignal)
  assert.equal(b.signal.aborted, false)
  assert.ok(!('member' in a))
  assert.notEqual(a.deliveryId, b.deliveryId)
  assert.ok(b.input.includes(second.id))
  run.sendMessage('main', { receivers: ['reviewer'], content: 'review' })
  await tick()
  assert.deepEqual(executions, [a.deliveryId, b.deliveryId, 'native'])
  assert.equal(run.busy, false)
  assert.deepEqual(closed, [])
  const closing = run.close()
  assert.equal(a.signal.aborted, true)
  assert.equal(run.close(), closing)
  release.resolve()
  await closing
  assert.deepEqual(closed, ['developer@api'])
})

test('exit aborts each live client before closing it and isolates cleanup failures', async (t) => {
  const playbook = await loadPlaybook({
    name: 'patch-review',
    source: 'project',
    directory: 'examples/patch-review',
  })
  const closed = []
  const failures = []
  const clients = new ScriptedClients(({ metadata: { id } }) => {
    const work = Promise.withResolvers()
    let signal
    return {
      run(turn) {
        signal = turn.signal
        return work.promise
      },
      async close() {
        closed.push([id, signal.aborted])
        work.resolve('late')
        if (id === 'developer@api') throw Error('disconnect')
      },
    }
  })
  const run = new BoardBinding(playbook, 'ship', {
    clients,
    log(event, detail) {
      if (event === 'client close failed') failures.push(detail)
    },
    main: new MainClient(() => {}),
  })
  t.after(() => run.close())
  run.sendMessage('main', { receivers: ['developer@api', 'developer@ui'], content: 'work' })
  await tick()
  await run.close()
  assert.deepEqual(closed, [
    ['developer@api', true],
    ['developer@ui', true],
  ])
  assert.equal(failures.length, 1)
  assert.match(failures[0], /developer@api/)
})

test('read_members separates role capacity from assigned identities and private diagnostics', async (t) => {
  const { run } = await team(
    t,
    async () => 'private result',
    (p) => {
      p.config.maxMembers = 2
      p.roles.get('developer').config.maxMembers = 3
      p.roles.get('reviewer').config.maxMembers = 0
    },
  )
  const before = run.readMembers('main')
  assert.equal(before.maxMembers, 2)
  assert.deepEqual(
    before.members.map((m) => m.id),
    ['main'],
  )
  assert.deepEqual(
    before.roles.find((r) => r.id === 'developer'),
    {
      id: 'developer',
      description: 'Implement a change and address review findings.',
      watch: ['reviews.changes_requested'],
      assigned: 0,
      maxMembers: 3,
    },
  )
  assert.deepEqual(
    before.roles.find((r) => r.id === 'reviewer'),
    {
      id: 'reviewer',
      description: 'Check the proposed change against its goal.',
      watch: ['changes.ready'],
      assigned: 0,
      maxMembers: 0,
    },
  )
  const api = 'developer@api'
  run.sendMessage('main', { receivers: [api], content: 'begin' })
  const queued = run.readMembers('main')
  assert.equal(queued.roles.find((r) => r.id === 'developer').assigned, 1)
  assert.equal(queued.members[1].phase, 'queued')
  assert.equal(queued.members[1].joinedAt, undefined)
  assert.equal(queued.members[1].pending, 1)
  await tick()
  const view = run.readMembers(api)
  assert.deepEqual(view.roles, queued.roles)
  assert.equal(view.members[0].role, 'leader')
  assert.equal(view.members[1].phase, 'idle')
  assert.ok(view.members[1].joinedAt)
  assert.equal(view.members[1].pending, 0)
  assert.equal(run.readMembers('main').members[1].lastResult, 'private result')
  assert.ok(!('lastResult' in view.members[1]))
  assert.ok(!('config' in view.members[1]))
  assert.ok(!('loops' in view))
})

test('a member can discover a watched topic before assignment and then address the assigned peer', async (t) => {
  const { run, calls, playbook } = await team(t)
  const id = 'developer@api'
  run.sendMessage('main', { receivers: [id], content: 'implement' })
  await tick()
  const { roles } = run.readMembers(id)
  const leader = roles.find((r) => r.id === 'leader')
  assert.equal(leader.description, playbook.description)
  assert.deepEqual(leader.watch, ['reviews.approved'])
  const reviewer = roles.find((r) => r.id === 'reviewer')
  assert.equal(reviewer.assigned, 0)
  assert.throws(
    () => run.sendMessage(id, { receivers: ['reviewer@new'], content: 'review' }),
    /UNKNOWN_MEMBER/,
  )
  const topic = reviewer.watch.pop()
  run.sendMessage(id, { topic, content: 'candidate' })
  await tick()
  const updated = run.readMembers(id)
  assert.deepEqual(updated.roles.find((r) => r.id === reviewer.id).watch, ['changes.ready'])
  const peer = updated.members.find((m) => m.role === reviewer.id)
  run.sendMessage(id, { receivers: [peer.id], content: 'extra evidence' })
  await tick()
  assert.deepEqual(
    calls.map((call) => call.id),
    [id, 'reviewer', 'reviewer'],
  )
})

test('late plugin activity cannot overwrite a new input', async (t) => {
  const p = await loadPlaybook({
    name: 'patch-review',
    source: 'project',
    directory: 'examples/patch-review',
  })
  const turns = []
  const run = new BoardBinding(p, 'receipts', {
    log() {},
    main: new MainClient(() => {}),
    clients: new ScriptedClients((member) => ({
      async close() {},
      run(input) {
        const gate = Promise.withResolvers()
        turns.push({ member, input, gate })
        return gate.promise
      },
    })),
  })
  t.after(() => run.close())
  const post = () => run.sendMessage('main', { content: 'check', receivers: ['developer'] })
  post()
  await tick()
  post()
  assert.equal(turns[0].member.status.pending, 1)
  turns[0].gate.resolve('done')
  await tick()
  const { member, input, gate } = turns[1]
  turns[0].input.activity('tool', 'late')
  assert.equal(member.status.activity, undefined)
  input.activity('tool', 'read')
  const snapshot = member.status
  assert.equal(snapshot.activity.name, 'read')
  assert.equal(snapshot.phase, 'running')
  gate.resolve('done')
  await tick()
  assert.equal(member.status.phase, 'idle')
  assert.equal(snapshot.phase, 'running')
})
