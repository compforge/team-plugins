import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { MainClient, ClientRegistry, Teamwork, resolvePost, loadPlaybook } from '../dist/index.js'

test('one session indexes qualified identities while identical topics, slots and clients stay local', async (t) => {
  const calls = []
  const host = { log() {} }
  const native = ({ metadata }) => ({
    async run() {
      calls.push(metadata.identity)
      return 'done'
    },
    async close() {},
  })
  const clients = new ClientRegistry(native)
  const team = new Teamwork(clients, new MainClient(() => {}))
  t.after(() => team.close())
  const definition = async (name) => {
    const p = await loadPlaybook({
      name: 'patch-review',
      source: 'project',
      directory: 'examples/patch-review',
    })
    p.name = name
    p.config.maxMembers = 1
    for (const role of [p.leader, ...p.roles.values()]) role.identity = name + '/' + role.id
    return p
  }
  const a = await definition('alpha')
  const b = await definition('beta')
  clients.register('alpha/reviewer', () => ({
    async run() {
      calls.push('special')
      return 'ok'
    },
    async close() {},
  }))
  const left = team.open(a, host)
  const right = team.open(b, host)
  assert.equal(team.members.role('alpha/reviewer'), a.roles.get('reviewer'))
  assert.equal(team.open(a, host), left)
  assert.deepEqual(team.boards.names(), ['alpha', 'beta'])
  assert.throws(
    () => resolvePost({ receivers: ['alpha/reviewer', 'beta/reviewer'], content: 'bad' }),
    /one Board/,
  )
  left.sendMessage('main', { topic: 'changes.ready', content: 'first' })
  await tick()
  assert.deepEqual(calls, ['special'])
  assert.equal(right.status().members.length, 1)
  const { playbook, input } = resolvePost({ receivers: ['beta/reviewer'], content: 'second' })
  team.boards.get(playbook).sendMessage('main', input)
  await tick()
  assert.deepEqual(calls, ['special', 'beta/reviewer/reviewer'])
  assert.equal(team.members.get('beta/reviewer/reviewer').id, 'reviewer')
  assert.equal(left.board.list('main').messages.length, 1)
  assert.throws(
    () => right.sendMessage('main', { receivers: ['developer'], content: 'over' }),
    /maxMembers/,
  )
  await team.close()
  assert.equal(team.members.get('alpha/reviewer/reviewer'), undefined)
  assert.throws(() => team.open(a, host), /closed/)
})

test('independent Leader queues serialize host admission and never delegate or wake themselves', async (t) => {
  const gate = Promise.withResolvers()
  const deliveries = []
  const events = []
  const team = new Teamwork(
    new ClientRegistry(),
    new MainClient(async ({ playbook, input }) => {
      deliveries.push([playbook, input])
      if (input === 'hold') await gate.promise
      if (input === 'fail') throw new Error('host unavailable')
    }),
  )
  t.after(() => team.close())
  const open = async (name) => {
    const pb = await loadPlaybook({
      name: 'patch-review',
      source: 'project',
      directory: 'examples/patch-review',
    })
    pb.name = name
    pb.leader.identity = name + '/leader'
    return team.open(pb, { log() {}, observe: (e) => events.push(e) })
  }
  const left = await open('left')
  const right = await open('right')
  left.alert('hold')
  right.alert('discard')
  await tick()
  assert.equal(left.busy, false)
  assert.equal(right.busy, false)
  assert.equal(team.members.get('right/leader/main').member.status.phase, 'running')
  assert.deepEqual(deliveries, [['left', 'hold']])
  await right.close()
  gate.resolve()
  await tick()
  left.alert('fail')
  await tick()
  left.alert('again')
  await tick()
  assert.deepEqual(deliveries, [
    ['left', 'hold'],
    ['left', 'fail'],
    ['left', 'again'],
  ])
  assert.equal(events.filter((e) => e.type === 'member.delivered').length, 2)
  assert.equal(events.filter((e) => e.type === 'member.failed').length, 1)
  assert.equal(
    events.some((e) => e.type === 'member.completed'),
    false,
  )
  assert.deepEqual(left.board.list('main').messages, [])
})
