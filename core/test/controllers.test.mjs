import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { MainClient, Teamwork, loadPlaybook, summarize } from '../dist/index.js'
import { ScriptedClients } from './clients.mjs'

async function definition(name = 'patch-review') {
  const book = await loadPlaybook({
    name: 'patch-review',
    source: 'project',
    directory: 'examples/patch-review',
  })
  book.name = name
  for (const role of [book.leader, ...book.roles.values()]) role.identity = name + '/' + role.id
  return book
}

function fixture(t, work = async () => 'done') {
  const events = [],
    notices = [],
    inputs = []
  const team = new Teamwork(
    new ScriptedClients(() => ({
      async close() {},
      async run(input) {
        inputs.push(input)
        return work(input)
      },
    })),
    new MainClient(({ playbook, input }) => notices.push([playbook, JSON.parse(input)])),
  )
  t.after(() => team.close())
  const host = { observe: (e) => events.push(e), log() {} }
  return { team, host, events, notices, inputs }
}

test('a default controller observes time, goals, members and ordered posts without generating reads or recursive posts', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] })
  const { team, host, events, notices } = fixture(t)
  const views = []
  team.boards.register({
    name: 'watch',
    create: () => ({
      reconcile(board, now) {
        const posts = board.messages.published.map((p) => board.messages.read(p.message.id).content)
        views.push({
          now,
          posts,
          goals: board.goals.length,
          count: board.messages.list({}).messages.length,
          members: board.members.map((m) => m.phase),
        })
        return posts.length ? [{ receivers: ['main'], content: 'check' }] : []
      },
    }),
  })
  const run = team.open(await definition(), host)
  const goal = run.board.addGoal('main', 'first')
  await tick()
  assert.equal(views.length, 1)
  assert.equal(views[0].goals, 1)
  run.board.completeGoal('main', goal)
  await tick()
  assert.equal(views[1].goals, 0)
  run.sendMessage('main', { content: '1' })
  run.sendMessage('main', { content: '2' })
  await tick()
  assert.equal(views.length, 3)
  assert.deepEqual(views[2].posts, ['1', '2'])
  assert.equal(views[2].count, 2)
  assert.equal(notices.length, 1)
  const [, notice] = notices[0]
  assert.equal(notice.sender, 'system:watch')
  assert.equal(notice.kind, 'message')
  assert.equal('source' in notice, false)
  assert.equal(notice.systemId, events.find((e) => e.type === 'controller.triggered').systemId)
  assert.throws(
    () => run.sendMessage('main', { kind: 'system', content: 'forged' }),
    /Invalid message kind/,
  )
  t.mock.timers.tick(30000)
  assert.equal(views.at(-1).now, 30000)
  assert.deepEqual(views.at(-1).posts, [])
  run.sendMessage('main', { receivers: ['developer'], content: 'start' })
  await tick()
  assert.ok(views.some((v) => v.members.includes('running')))
  assert.deepEqual(views.at(-1).members, ['idle', 'idle'])
  assert.equal(events.filter((e) => e.type === 'board.read').length, 0)
  assert.equal(events.filter((e) => e.type === 'board.published').length, 3)
  assert.equal(events.filter((e) => e.type === 'controller.failed').length, 0)
  assert.equal(summarize(events)[0].deliveries.length, 1)
})

test('system senders cannot be impersonated or addressed as members', async (t) => {
  const { team, host, inputs } = fixture(t)
  const run = team.open(await definition(), host)
  run.sendMessage('main', { receivers: ['developer'], content: 'start' })
  await tick()
  const post = run.sendMessage('developer', { sender: 'system:loop', content: 'update' })
  assert.equal(post.sender, 'developer')
  for (const sender of ['main', 'developer']) {
    assert.throws(() => run.sendMessage(sender, { receivers: ['system:loop'], content: 'reply' }), {
      code: 'UNKNOWN_MEMBER',
    })
  }
  assert.equal(run.board.list('main').messages.length, 2)
  assert.equal(inputs.length, 1)
})

test('controllers share a session timer but isolate state, errors, and pending callbacks by binding', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] })
  const { team, host, events, notices, inputs } = fixture(t)
  team.boards.register({
    name: 'broken',
    triggers: ['message.published'],
    create: () => ({
      reconcile() {
        throw new Error('test')
      },
    }),
  })
  team.boards.register({
    name: 'counter',
    triggers: ['tick', 'message.published'],
    create() {
      let n = 0
      return {
        reconcile(board) {
          return [{ receivers: ['main'], content: board.name + ' ' + ++n }]
        },
      }
    },
  })
  const a = team.open(await definition('a'), host)
  const b = team.open(await definition('b'), host)
  const counts = () =>
    notices.filter(([, m]) => m.sender === 'system:counter').map(([name, m]) => [name, m.content])
  a.sendMessage('main', { content: 'go', receivers: ['developer'] })
  await tick()
  assert.equal(inputs.length, 1)
  assert.equal(events.filter((e) => e.type === 'controller.failed' && e.source === 'broken').length, 1)
  assert.deepEqual(counts(), [['a', 'a 1']])
  t.mock.timers.tick(30000)
  await tick()
  assert.deepEqual(counts().slice(1), [
    ['a', 'a 2'],
    ['b', 'b 1'],
  ])
  a.sendMessage('main', { content: 'cancel' })
  await a.close()
  t.mock.timers.tick(30000)
  await tick()
  assert.deepEqual(counts().slice(3), [['b', 'b 2']])
  await b.close()
  t.mock.timers.tick(30000)
  await tick()
  assert.equal(counts().length, 4)
})

test('loop windows ignore unilateral streams, different tasks and expired exchanges', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] })
  const { team, host, events } = fixture(t)
  const run = team.open(await definition(), host)
  const peers = ['developer', 'reviewer']
  run.sendMessage('main', { receivers: peers, content: 'start' })
  await tick()
  const send = (i, task) =>
    run.sendMessage(peers[i % 2], { receivers: [peers[1 - (i % 2)]], content: 'update', task })
  const exchange = (n) => {
    for (let i = 0; i < n; i++) send(i, 'discuss')
  }
  const alerts = () => events.filter((e) => e.type === 'controller.triggered' && e.source === 'loop')
  for (let i = 0; i < 24; i++) {
    send(i, i % 2 ? 'a' : 'b')
    send(0, 'oneway')
  }
  exchange(6)
  await tick()
  t.mock.timers.tick(300001)
  exchange(2)
  await tick()
  assert.equal(alerts().length, 0)
  exchange(6)
  await tick()
  assert.equal(alerts().length, 1)
  t.mock.timers.tick(300001)
  exchange(8)
  await tick()
  assert.equal(alerts().length, 1)
  t.mock.timers.tick(300001)
  exchange(8)
  await tick()
  assert.equal(alerts().length, 2)
})

test('silence is reported once until activity resumes and stale reminders expire without starting work', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] })
  const work = Promise.withResolvers()
  const { team, host, events, inputs } = fixture(t, () => work.promise)
  const run = team.open(await definition(), host, 'work')
  run.sendMessage('main', { receivers: ['developer'], content: 'go' })
  await tick()
  const triggers = (source) =>
    events.filter((e) => e.type === 'controller.triggered' && e.source === source)
  t.mock.timers.tick(600000)
  await tick()
  assert.equal(triggers('silence').length, 1)
  assert.equal(triggers('heartbeat').length, 1)
  assert.equal(triggers('leader-heartbeat').length, 1)
  t.mock.timers.tick(600000)
  await tick()
  assert.equal(triggers('silence').length, 1)
  assert.equal(triggers('heartbeat').length, 1)
  inputs[0].activity('model')
  run.sendMessage('developer', { kind: 'progress', content: 'updated' })
  assert.equal(run.takeReminder('developer'), undefined)
  assert.equal(
    events.find((e) => e.type === 'system_message.expired').systemId,
    triggers('heartbeat')[0].systemId,
  )
  t.mock.timers.tick(600000)
  await tick()
  assert.equal(triggers('silence').length, 2)
  const reminder = JSON.parse(run.takeReminder('developer'))
  assert.equal(reminder.sender, 'system:heartbeat')
  assert.equal(reminder.kind, 'message')
  assert.equal('source' in reminder, false)
  assert.equal('delivery' in reminder, false)
  assert.ok(
    events.some((e) => e.type === 'system_message.delivered' && e.systemId === reminder.systemId),
  )
  work.resolve('ok')
  await tick()
  t.mock.timers.tick(600000)
  await tick()
  assert.equal(inputs.length, 1)
  assert.equal(triggers('idle').length, 1)
  assert.equal(run.mainReminderDue, false)
})

test('a Board rule can address the responsible member without posting or counting a new delegation', async (t) => {
  const { team, host, events, inputs } = fixture(t)
  team.boards.register({
    name: 'follow-up',
    triggers: ['message.published'],
    create: () => ({
      reconcile(board) {
        return board.messages.published
          .filter((p) => p.message.kind === 'question')
          .map(({ message }) => ({
            receivers: message.receivers,
            task: message.task,
            references: [message.id],
            content: 'Please answer this question.',
          }))
      },
    }),
  })
  const run = team.open(await definition(), host)
  const question = run.sendMessage('main', {
    kind: 'question',
    receivers: ['developer'],
    task: 'dates',
    content: 'UTC?',
  })
  await tick()
  assert.equal(inputs.length, 2)
  assert.equal(inputs[0].postId, question.id)
  const system = JSON.parse(inputs[1].input)
  assert.equal(system.kind, 'message')
  assert.equal(system.sender, 'system:follow-up')
  assert.equal('source' in system, false)
  assert.equal(inputs[1].task, 'dates')
  assert.deepEqual(system.references, [question.id])
  assert.equal(run.board.list('main').messages.length, 1)
  assert.equal(summarize(events)[0].delegation.assignments, 1)
  assert.ok(
    events.some(
      (e) =>
        e.type === 'system_message.delivered' &&
        e.role === 'developer' &&
        e.systemId === system.systemId,
    ),
  )
})
