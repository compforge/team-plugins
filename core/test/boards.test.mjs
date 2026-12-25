import { ScriptedClients } from './clients.mjs'
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setImmediate as tick } from 'node:timers/promises'
import {
  MainClient,
  BoardBinding,
  loadPlaybook,
  readBoard,
  readBoardCounts,
  readBoardPage,
  readBoardActivity,
  listBoards,
} from '../dist/index.js'

const definition = {
  directory: fileURLToPath(new URL('../../examples/patch-review', import.meta.url)),
  name: 'patch-review',
  source: 'project',
}
const playbook = await loadPlaybook(definition)
const scope = { harness: 'codex', session: 'thread-one' }
const home = process.env.HOME
beforeEach(() => {
  process.env.HOME = mkdtempSync(join(tmpdir(), 'teamwork-boards-'))
})
afterEach(() => {
  rmSync(process.env.HOME, { recursive: true, force: true })
  process.env.HOME = home
})

const host = {
  log() {},
  main: new MainClient(() => {}),
  clients: new ScriptedClients(() => ({
    async close() {},
    async run() {
      throw Error('Unexpected dispatch')
    },
  })),
}
const snapshot = () => readBoard(scope.harness, scope.session, playbook.name)

test('reopening preserves evidence and identity without replaying deliveries or private context', async () => {
  const deliveries = []
  const runtime = {
    ...host,
    clients: new ScriptedClients(({ metadata: { id } }) => ({
      async close() {},
      async run() {
        deliveries.push(id)
        return 'private result'
      },
    })),
  }
  let run = new BoardBinding(playbook, 'Check dates', runtime, scope)
  const first = run.id
  const developer = run.sendMessage('main', { content: 'shared request', receivers: ['developer@api'] })
    .receivers[0]
  await tick()
  run.sendMessage(developer, { topic: 'changes.ready', content: 'Tests passed' })
  await tick()
  assert.deepEqual(deliveries, ['developer@api', 'reviewer'])
  const report = run.board.publish(developer, {
    kind: 'progress',
    where: 'src/dates',
    task: 'dates',
    content: 'Check historic dates',
  })
  run.sendMessage(developer, { content: 'shared question', receivers: ['main'] })
  run.board.report('main', 'Review in progress')
  const goal = run.board.goals('main')[0]
  run.board.completeGoal('main', goal.id)
  run.board.upsertGoal('main', 'Check offsets')
  const previous = snapshot()
  assert.equal(previous.members[0].identity, 'patch-review/leader/main')
  assert.equal(previous.members[0].role, 'leader')
  const late = run.board
  run.close()
  run = new BoardBinding(playbook, 'Check offsets', runtime, scope)
  try {
    assert.throws(() => late.report('main', 'Late post'))
    await tick()
    assert.notEqual(run.id, first)
    assert.deepEqual(deliveries, ['developer@api', 'reviewer'])
    const [main, api] = run.board.members('main')
    assert.equal(main.role, 'leader')
    assert.equal(api.progress.messageId, report.id)
    assert.equal(api.progress.where, 'src/dates')
    assert.ok(run.newSessionPrompt(developer, 'Continue').includes(report.id))
    assert.equal(api.identity, 'patch-review/developer/api')
    assert.deepEqual(snapshot().members[1], { ...previous.members[1], conditions: api.conditions })
    assert.deepEqual(
      api.conditions.map((c) => c.status),
      ['True', 'Unknown'],
    )
    assert.ok(api.lastDeliveryAt)
    assert.match(run.newSessionPrompt(developer, 'Continue'), /read_messages/)
    assert.deepEqual(
      run.board.goals('main').map((g) => g.text),
      ['Check offsets'],
    )
    run.board.read('main', previous.messages[0].id)
    const current = snapshot()
    assert.deepEqual(current.messages, previous.messages)
    assert.equal(current.messages.length, 5)
    const delivery = current.history.find((op) => op.action === 'deliver' && op.member === developer)
    assert.equal(delivery.detail.method, 'run')
    assert.ok(delivery.detail.deliveryId)
    assert.equal(delivery.detail.postId, current.messages[0].id)
    assert.deepEqual(current.history.find((op) => op.action === 'complete').detail, goal)
    assert.equal(current.history.at(-1).activationId, run.id)
    assert.equal(current.history.at(-1).action, 'read')
    assert.doesNotMatch(JSON.stringify(current), /private|Late post/)
    assert.deepEqual(snapshot().members, current.members)
    assert.equal(
      run.sendMessage('main', { content: 'Follow up', receivers: ['developer@api'] }).receivers[0],
      developer,
    )
    await tick()
    assert.equal(deliveries.at(-1), developer)
  } finally {
    run.close()
  }
})

test('same member on separate Boards has no shared context across sessions, harnesses or Playbooks', () => {
  assert.deepEqual(listBoards('codex'), [])
  assert.throws(snapshot)
  assert.throws(() => new BoardBinding(playbook, 'Test', host, { ...scope, session: '..' }))
  const first = new BoardBinding(playbook, 'Original', host, scope)
  first.board.report('main', 'First only')
  assert.throws(() => new BoardBinding(playbook, 'Conflict', host, scope), /already active/)
  first.close()
  for (const [pb, location] of [
    [playbook, { ...scope, session: 'thread-two' }],
    [playbook, { ...scope, harness: 'dsh' }],
    [{ ...playbook, name: 'another' }, scope],
  ]) {
    const run = new BoardBinding(pb, 'Second', host, location)
    const board = readBoard(location.harness, location.session, pb.name)
    assert.equal(board.members[0].identity, pb.name + '/leader/main')
    assert.deepEqual(board.messages, [])
    assert.deepEqual(
      board.goals.map((g) => g.text),
      ['Second'],
    )
    run.close()
  }
  assert.equal(listBoards('codex').length, 3)
  assert.equal(listBoards('dsh').length, 1)
  assert.equal(snapshot().messages.length, 1)
  assert.equal(
    statSync(join(process.env.HOME, '.teamwork/sessions/codex/thread-one/patch-review/board.sqlite'))
      .mode & 0o777,
    0o600,
  )
})

test('goal revisions survive reopen in creation order and completion preserves the final text', () => {
  const run = new BoardBinding(playbook, 'First', host, scope)
  const [first] = run.board.goals('main')
  const second = run.board.upsertGoal('main', 'Second')
  const revised = run.board.upsertGoal('main', 'Revised', first.id)
  assert.deepEqual(run.board.upsertGoal('main', 'Revised', first.id), revised)
  run.close()
  assert.deepEqual(snapshot().goals, [revised, second])
  const next = new BoardBinding(playbook, undefined, host, scope)
  assert.equal(next.goal, 'Revised')
  assert.deepEqual(next.board.completeGoal('main', first.id), revised)
  next.close()
  const { goals, history } = snapshot()
  assert.deepEqual(goals, [second])
  assert.deepEqual(
    history
      .filter((op) => op.zone === 'goals' && op.detail?.id === first.id)
      .map((op) => [op.action, op.detail]),
    [
      ['add', first],
      ['update', revised],
      ['complete', revised],
    ],
  )
})

test('a full Board can be resumed without silently evicting a goal', async () => {
  const pb = { ...playbook, config: { ...playbook.config, maxGoals: 1 } }
  const notices = []
  new BoardBinding(pb, 'First', host, scope).close()
  const run = new BoardBinding(
    pb,
    'Later',
    {
      ...host,
      main: new MainClient(({ input }) => notices.push(input)),
    },
    scope,
  )
  await tick()
  assert.match(notices.join(' '), /not on the Board/)
  assert.throws(() => run.board.upsertGoal('main', 'Overflow'))
  run.board.completeGoal('main', snapshot().goals[0].id)
  run.board.upsertGoal('main', 'Later')
  run.close()
  assert.deepEqual(
    snapshot().goals.map((g) => g.text),
    ['Later'],
  )
})

test('a dead host leaves committed Board writes and no live claim', () => {
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { loadPlaybook, BoardBinding } from '${new URL('../dist/index.js', import.meta.url).href}'
    const run=new BoardBinding(await loadPlaybook(${JSON.stringify(definition)}),'Original',{log(){}},${JSON.stringify(scope)})
    run.board.report('main','Before crash')
    process.exit(0)
  `,
    ],
    { encoding: 'utf8' },
  )
  assert.equal(child.status, 0, child.stderr)
  assert.equal(snapshot().members[0].role, 'leader')
  const run = new BoardBinding(playbook, 'New', host, scope)
  assert.deepEqual(
    run.board.goals('main').map((g) => g.text),
    ['Original', 'New'],
  )
  assert.equal(snapshot().messages.length, 1)
  assert.equal(run.busy, false)
  run.close()
})

const page = (options) => readBoardPage(scope.harness, scope.session, playbook.name, options)

test('Board previews page both ways in publication order, even with identical timestamps and long Unicode inputs', (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const run = new BoardBinding(playbook, 'Check reports', host)
  try {
    const posts = Array.from({ length: 55 }, (_, i) =>
      run.board.report('main', '📦报告"\n'.repeat(100) + 'Éclair ' + i),
    )
    const list = (options) => {
      const { messages, before, after } = run.board.list('main', { limit: 50, ...options })
      assert.ok(Buffer.byteLength(JSON.stringify(messages)) <= 8192)
      for (const m of messages) {
        assert.ok(!('input' in m))
        assert.doesNotMatch(m.preview, /Éclair|�/)
      }
      return { ids: messages.map((m) => m.id), before, after }
    }
    const last = list()
    assert.ok(last.ids.length > 0 && last.ids.length < 50)
    assert.equal(last.after, undefined)
    const ids = [...last.ids]
    let current = last
    while (current.before) {
      assert.equal(current.before, current.ids[0])
      current = list({ before: current.before })
      assert.equal(current.after, current.ids.at(-1))
      ids.unshift(...current.ids)
    }
    assert.deepEqual(
      ids,
      posts.map((p) => p.id),
    )
    const forward = [...current.ids]
    while (current.after) {
      current = list({ after: current.after })
      forward.push(...current.ids)
    }
    assert.deepEqual(forward, ids)
    assert.deepEqual(list({ query: 'éCLAIR 51' }).ids, [posts[51].id])
    assert.deepEqual(run.board.read('main', posts[51].id), posts[51])
  } finally {
    run.close()
  }
})

test('pages retain sender and role across activation and omit unrelated bodies from summaries', async (t) => {
  let run = new BoardBinding(
    playbook,
    'Check reports',
    {
      ...host,
      clients: new ScriptedClients(({ metadata: { id } }) => ({
        async close() {},
        async run() {
          return 'ok'
        },
      })),
    },
    scope,
  )
  const api = run.sendMessage('main', { content: 'Check API', receivers: ['developer@api'] })
    .receivers[0]
  await tick()
  const older = run.board.report(api, 'unrelated-payload-' + 'x'.repeat(100000))
  const candidate = run.sendMessage(api, { topic: 'changes.ready', content: 'Checked patch' })
  await tick()
  const local = run.board.report(api, 'Checked locally')
  const leader = run.board.report('main', 'Checked all')
  run.close()
  const args = [scope.harness, scope.session, playbook.name]
  const all = snapshot()
  const [request, , patch] = all.messages
  assert.equal(patch.id, candidate.id)
  assert.ok(Object.isFrozen(patch) && Object.isFrozen(patch.receivers))
  assert.deepEqual(patch.receivers, [])
  assert.deepEqual(all.messages, [request, older, patch, local, leader])
  assert.deepEqual(
    all.history.filter((op) => op.action === 'publish').map((op) => [op.member, op.role]),
    [
      ['main', 'leader'],
      [api, 'developer'],
      [api, 'developer'],
      [api, 'developer'],
      ['main', 'leader'],
    ],
  )
  const parse = JSON.parse
  t.mock.method(JSON, 'parse', (value, ...rest) => {
    assert.ok(!String(value).includes('unrelated-payload-'), 'unexpected history hydration')
    return parse(value, ...rest)
  })
  run = new BoardBinding(playbook, 'Check reports', host, scope)
  try {
    assert.deepEqual(readBoardCounts(...args), { members: 3, goals: 1, messages: 5 })
    const activity = readBoardActivity(...args)
    assert.ok(!('messages' in activity))
    assert.deepEqual(
      activity.history.filter((op) => op.action === 'publish').map((op) => op.detail),
      all.messages.map(({ content, ...metadata }) => metadata),
    )
    const filter = { role: 'developer', query: 'checked', limit: 1 }
    const newest = page(filter)
    assert.deepEqual(newest.messages, [local])
    assert.equal(newest.before, local.id)
    assert.equal(newest.after, undefined)
    assert.equal(newest.total, 5)
    assert.equal(newest.matched, 2)
    assert.deepEqual(newest.senders, [api, 'main'])
    assert.deepEqual(newest.roles, ['developer', 'leader'])
    assert.deepEqual(newest.topics, ['changes.ready'])
    const previous = page({ ...filter, before: newest.before })
    assert.deepEqual(previous.messages, [patch])
    assert.equal(previous.before, undefined)
    assert.equal(previous.after, patch.id)
    assert.deepEqual(page({ ...filter, after: previous.after }).messages, [local])
    assert.deepEqual(
      page({ sender: api, role: 'developer', kind: 'progress', query: 'locally' }).messages,
      [local],
    )
    assert.deepEqual(page({ query: patch.id }).messages, [patch])
    assert.deepEqual(page({ sender: api, role: 'leader' }).messages, [])
    assert.deepEqual(
      run.board
        .list('main', { role: 'developer', sender: api, query: 'locally' })
        .messages.map((m) => m.id),
      [local.id],
    )
    assert.deepEqual(run.board.read('main', local.id), local)
    assert.equal(run.busy, false)
  } finally {
    run.close()
  }
})

test('invalid filters and foreign or ambiguous cursors fail without recording a read', () => {
  const run = new BoardBinding(playbook, 'Check reports', host, scope)
  try {
    const { id } = run.board.report('main', 'Checked')
    const count = snapshot().history.length
    for (const invalid of [
      { before: id, after: id },
      { before: 'unknown' },
      { after: '' },
      { sender: ' ' },
      { role: null },
      { kind: 'other' },
      { query: ' ' },
      { member: 'main' },
      ...[-1, 0, 1.5, 51, '5', null].map((limit) => ({ limit })),
    ]) {
      assert.throws(() => run.board.list('main', invalid))
      assert.throws(() => page(invalid))
    }
    assert.equal(snapshot().history.length, count)
  } finally {
    run.close()
  }
})

test('a dead Main leaves one private reference per member, scoped to its Board and execution settings', async () => {
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import {loadPlaybook,BoardBinding,ClientRegistry} from '${new URL('../dist/index.js', import.meta.url).href}'
    const pb = await loadPlaybook(${JSON.stringify(definition)})
    pb.roles.get('developer').config={harness:'codex',models:['test','second']}
    const run = new BoardBinding(pb,'Original',{cwd:'/project',log(){},clients:new ClientRegistry(()=>({async close(){},run: async()=>{}}))},${JSON.stringify(scope)})
    for (const name of ['api','ui']) run.bound(run.sendMessage('main',{content:'old task',receivers:['developer@'+name]}).receivers[0],'acp','private-'+name)
    process.exit(0)
  `,
    ],
    { encoding: 'utf8' },
  )
  assert.equal(child.status, 0, child.stderr)
  assert.doesNotMatch(JSON.stringify(snapshot()), /private-|sessionRef/)
  const open = (harness = 'codex', model = 'test', cwd = '/project', session = scope.session) => {
    const roles = new Map(playbook.roles)
    roles.set('developer', { ...roles.get('developer'), config: { harness, models: [model, 'second'] } })
    return new BoardBinding({ ...playbook, roles }, 'Original', { ...host, cwd }, { ...scope, session })
  }
  const id = 'developer@api'
  for (const args of [['other'], ['codex', 'other'], ['codex', 'test', '/other']]) {
    const run = open(...args)
    assert.equal(run.previousSession(id, 'acp'), undefined)
    run.close()
  }
  const other = open('codex', 'test', '/project', 'other')
  other.sendMessage('main', { content: 'new task', receivers: ['developer@api'] }).receivers[0]
  assert.equal(other.previousSession(id, 'acp'), undefined)
  other.close()
  let run = open()
  assert.equal(run.busy, false)
  assert.equal(run.previousSession(id, 'codex'), undefined)
  assert.equal(run.previousSession(id, 'acp'), 'private-api')
  assert.equal(run.previousSession('developer@ui', 'acp'), 'private-ui')
  assert.doesNotMatch(JSON.stringify(run.board.members('main')), /private-|sessionRef/)
  run.bound(id, 'acp', 'replacement')
  run.released(id, 'private-api')
  run.released('developer@ui', 'private-ui')
  run.close()
  run = open()
  assert.equal(run.previousSession(id, 'acp'), 'replacement')
  assert.equal(run.previousSession('developer@ui', 'acp'), 'private-ui')
  run.close()
})

test('a reserved member is visible immediately but never restored before joining', async () => {
  const run = new BoardBinding(playbook, 'assign', host, scope)
  const post = run.sendMessage('main', { content: 'not started', receivers: ['developer@api'] })
  const live = snapshot().members[1]
  assert.equal(live.id, 'developer@api')
  assert.equal(live.phase, 'queued')
  assert.equal(live.joinedAt, undefined)
  run.close()
  assert.deepEqual(
    snapshot().members.map((m) => m.id),
    ['main'],
  )
  const next = new BoardBinding(playbook, 'assign', host, scope)
  try {
    const view = next.readMembers('main')
    assert.deepEqual(
      view.members.map((m) => m.id),
      ['main'],
    )
    assert.equal(view.roles.find((r) => r.id === 'developer').assigned, 0)
    assert.equal(next.readMessage('main', post.id).content, 'not started')
    await tick()
    assert.equal(next.busy, false)
  } finally {
    next.close()
  }
})

test('reopening a Board retains posts but starts a fresh loop window', async () => {
  const events = []
  const runtime = {
    ...host,
    observe: (event) => events.push(event),
    clients: new ScriptedClients(() => ({
      async close() {},
      async run() {
        return 'ok'
      },
    })),
  }
  let run = new BoardBinding(playbook, 'release', runtime, scope)
  const peers = ['developer', 'reviewer']
  const post = (i) =>
    run.sendMessage(peers[i % 2], { content: 'review', task: 'x', receivers: [peers[1 - (i % 2)]] })
  try {
    run.sendMessage('main', { receivers: peers, content: 'begin' })
    await tick()
    for (let i = 0; i < 7; i++) post(i)
    await tick()
    await run.close()
    run = new BoardBinding(playbook, undefined, runtime, scope)
    post(7)
    await tick()
    assert.equal(run.board.list('main').messages.length, 9)
    assert.equal(
      events.filter((e) => e.type === 'controller.triggered' && e.source === 'loop').length,
      0,
    )
  } finally {
    await run.close()
  }
})

test('removal survives restore without losing evidence or resurrecting old task and session bindings', async () => {
  const book = await loadPlaybook(definition)
  const topic = 'system.roles.developer.members.changed'
  book.leader.watch.push(topic)
  const runtime = {
    ...host,
    clients: new ScriptedClients(() => ({
      async close() {},
      async run() {
        return 'done'
      },
    })),
  }
  let run = new BoardBinding(book, undefined, runtime, scope)
  const member = 'developer@api'
  run.sendMessage('main', { receivers: ['developer@first'], content: 'first' })
  run.sendMessage('main', { receivers: [member], task: 'prior', content: 'work' })
  await tick()
  run.bound(member, 'codex', 'previous')
  const post = run.sendMessage(member, { task: 'prior', content: 'evidence' })
  await run.removeMember('main', member)
  await tick()
  await run.close()
  run = new BoardBinding(book, undefined, runtime, scope)
  try {
    await tick()
    assert.equal(run.board.list('main', { topic }).messages.length, 3)
    assert.deepEqual(
      run.status().members.map((m) => m.id),
      ['main', 'developer@first'],
    )
    assert.equal(run.readMessage('main', post.id).content, 'evidence')
    assert.throws(() => run.sendMessage('main', { replyTo: post.id, content: 'late' }), /removed/)
    assert.throws(
      () => run.sendMessage('developer@first', { receivers: [member], content: 'late' }),
      /UNKNOWN_MEMBER/,
    )
    run.sendMessage('main', { receivers: [member], content: 'fresh' })
    await tick()
    assert.equal(run.previousSession(member, 'codex'), undefined)
    assert.throws(() => run.sendMessage('main', { replyTo: post.id, content: 'late' }), /removed/)
    assert.deepEqual(
      run.sendMessage('main', { receivers: ['developer'], task: 'prior', content: 'new' }).receivers,
      ['developer@first'],
    )
  } finally {
    await run.close()
  }
})
