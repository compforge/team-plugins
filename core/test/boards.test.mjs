import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setImmediate as tick } from 'node:timers/promises'
import { PlaybookRun, loadPlaybook, readBoard, listBoards } from '../dist/index.js'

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
  notify() {},
  async run() {
    throw Error('Unexpected dispatch')
  },
}
const snapshot = () => readBoard(scope.harness, scope.session, playbook.name)

test('reopening preserves evidence and identity without replaying deliveries or private context', async () => {
  const deliveries = []
  const runtime = {
    ...host,
    async run(_role, _input, _signal, _batch, id) {
      deliveries.push(id)
      run.received(id)
      return 'private result'
    },
  }
  let run = new PlaybookRun(playbook, 'Check dates', runtime, scope)
  const first = run.id
  const developer = run.delegate('developer', 'private assignment', 'api')
  await tick()
  run.board.publish(developer, 'submit-change', { text: 'Tests passed' })
  await tick()
  assert.deepEqual(deliveries, ['developer@api', 'reviewer'])
  run.board.report(developer, 'Check historic dates')
  run.ask(developer, 'private question')
  assert.throws(() => run.cover('reviewer', ' '), /reason/)
  assert.ok(!snapshot().history.some((op) => op.action === 'cover'))
  run.cover('reviewer', '  Backend unavailable token=private  ')
  run.board.report('main', 'Review in progress')
  const goal = run.board.goals('main')[0]
  run.board.completeGoal('main', goal)
  run.board.addGoal('main', 'Check offsets')
  const previous = snapshot()
  assert.equal(previous.members[0].identity, 'patch-review/leader/main')
  assert.equal(previous.members[0].role, 'reviewer')
  const late = run.board
  run.close()
  run = new PlaybookRun(playbook, 'Check offsets', runtime, scope)
  try {
    assert.throws(() => late.report('main', 'Late post'))
    await tick()
    assert.notEqual(run.id, first)
    assert.deepEqual(deliveries, ['developer@api', 'reviewer'])
    assert.deepEqual(run.status().questions, {})
    const [main, api] = run.board.members('main')
    assert.equal(main.role, 'leader')
    assert.equal(api.identity, 'patch-review/developer/api')
    assert.deepEqual(snapshot().members[1], previous.members[1])
    assert.ok(api.lastWakeAt)
    assert.match(run.newSessionPrompt(developer, 'Continue'), /latest collaboration post/)
    assert.deepEqual(
      run.board.goals('main').map((g) => g.text),
      ['Check offsets'],
    )
    run.board.read('main', previous.messages[0].id)
    const current = snapshot()
    assert.deepEqual(current.messages, previous.messages)
    assert.equal(current.messages.length, 3)
    assert.deepEqual(current.history.find((op) => op.action === 'complete').detail, goal)
    const cover = current.history.find((op) => op.action === 'cover')
    assert.equal(cover.identity, main.identity)
    assert.deepEqual(cover.detail, { role: 'reviewer', reason: 'Backend unavailable token=[redacted]' })
    assert.equal(current.history.at(-1).activationId, run.id)
    assert.equal(current.history.at(-1).action, 'read')
    assert.doesNotMatch(JSON.stringify(current), /private|Late post/)
    assert.throws(() => run.history('unknown'))
    assert.throws(() => run.history(developer, -1))
    for (let i = 0; i < 31; i++) run.board.goals(developer)
    const firstPage = run.history(developer)
    assert.ok(firstPage.next)
    const secondPage = run.history(developer, firstPage.next)
    assert.equal(secondPage.next, undefined)
    assert.deepEqual([...firstPage.operations, ...secondPage.operations], snapshot().history)
    assert.deepEqual(snapshot().members, current.members)
    assert.equal(run.delegate('developer', 'Follow up', 'api'), developer)
    await tick()
    assert.equal(deliveries.at(-1), developer)
  } finally {
    run.close()
  }
})

test('same member on separate Boards has no shared context across sessions, harnesses or Playbooks', () => {
  assert.deepEqual(listBoards('codex'), [])
  assert.throws(snapshot)
  assert.throws(() => new PlaybookRun(playbook, 'Test', host, { ...scope, session: '..' }))
  const first = new PlaybookRun(playbook, 'Original', host, scope)
  first.board.report('main', 'First only')
  assert.throws(() => new PlaybookRun(playbook, 'Conflict', host, scope), /already active/)
  first.close()
  for (const [pb, location] of [
    [playbook, { ...scope, session: 'thread-two' }],
    [playbook, { ...scope, harness: 'dsh' }],
    [{ ...playbook, name: 'another' }, scope],
  ]) {
    const run = new PlaybookRun(pb, 'Second', host, location)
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

test('a full Board can be resumed without silently evicting a goal', async () => {
  const pb = { ...playbook, config: { ...playbook.config, maxGoals: 1 } }
  const notices = []
  new PlaybookRun(pb, 'First', host, scope).close()
  const run = new PlaybookRun(
    pb,
    'Later',
    {
      ...host,
      notify(text) {
        notices.push(text)
      },
    },
    scope,
  )
  await tick()
  assert.match(notices.join(' '), /not on the Board/)
  assert.throws(() => run.board.addGoal('main', 'Overflow'))
  run.board.completeGoal('main', snapshot().goals[0])
  run.board.addGoal('main', 'Later')
  run.close()
  assert.deepEqual(
    snapshot().goals.map((g) => g.text),
    ['Later'],
  )
})

test('a dead host leaves committed Board writes and no live claim or role cover', () => {
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { loadPlaybook, PlaybookRun } from '${new URL('../dist/index.js', import.meta.url).href}'
    const run=new PlaybookRun(await loadPlaybook(${JSON.stringify(definition)}),'Original',{log(){},notify(){}},${JSON.stringify(scope)})
    run.cover('developer', 'No developer slot')
    run.board.report('main','Before crash')
    process.exit(0)
  `,
    ],
    { encoding: 'utf8' },
  )
  assert.equal(child.status, 0, child.stderr)
  assert.equal(snapshot().members[0].role, 'leader')
  const run = new PlaybookRun(playbook, 'New', host, scope)
  assert.deepEqual(
    run.board.goals('main').map((g) => g.text),
    ['Original', 'New'],
  )
  assert.equal(snapshot().messages.length, 1)
  assert.equal(run.busy, false)
  run.close()
})
