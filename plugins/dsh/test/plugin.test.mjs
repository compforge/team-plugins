import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, cp, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import Subagents, { SubagentError } from '@deepseek-ai/dsh-subagent'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionQuery from '@deepseek-ai/dsh-session-query'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { listBoards, readBoard } from '@compforge/teamwork'
import * as plugin from '../dist/plugin.js'

import { Script, reviewScript } from './script.mjs'
function prompt(agent, text) {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}
async function fixture(t, reply, command, providerName = 'spawn', persist = true) {
  const ctx = new Context()
  const cwd = await mkdtemp(join(tmpdir(), 'teamwork-test-'))
  const previous = process.env.HOME
  const home = join(cwd, 'home')
  process.env.HOME = home
  t.after(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      if (previous === undefined) delete process.env.HOME
      else process.env.HOME = previous
    }
    await rm(cwd, { recursive: true, force: true })
  })
  await cp(
    new URL('../../../examples/patch-review/', import.meta.url),
    join(cwd, '.agents/playbooks/patch-review'),
    { recursive: true },
  )
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  if (persist) await ctx.plugin(Jsonl, { root: join(cwd, 'sessions') })
  await ctx.plugin(AgentLoop, {})
  if (persist) await ctx.plugin(SessionQuery)
  await ctx.plugin(SkillRegistry)
  await ctx.plugin(Subagents)
  await ctx.plugin(Spawn, { providerName })
  if (command) {
    await mkdir(join(home, '.teamwork'), { recursive: true })
    await writeFile(
      join(home, '.teamwork/config.json'),
      JSON.stringify({
        harnesses: { codex: command },
        roles: { 'patch-review/developer': { harness: 'codex' } },
      }),
    )
  }
  await ctx.plugin(plugin)
  const model = new Script(reply)
  ctx.llm.registerAdapter(['script'], model)
  const errors = []
  ctx.on('agent/error', ({ error }) => errors.push(String(error)))
  const leader = await ctx.agentLoop.create('leader', { provider: 'script', model: 'script' }, { cwd })
  const ids = []
  ctx.on('subagent/start', ({ id }) => ids.push(id))
  const tools = () => ctx.tools.getAll(leader).map((x) => x.name)
  assert.ok(tools().includes('playbook_activate'), tools().join(','))

  async function settle() {
    while (true) {
      await leader.whenIdle()
      const seq = leader.session.seq
      if (
        !(await ctx.subagents.waitForTreeWork(leader)) &&
        leader.status === 'idle' &&
        leader.session.seq === seq
      )
        break
    }
    assert.deepEqual(errors, [])
    assert.deepEqual(leader.inbox.nextStep, [])
  }
  return { leader, errors, model, tools, ids, settle, cwd, ctx }
}

test('DSH discovers a project override and activates the user definition by name', async (t) => {
  const { leader, ctx, cwd } = await fixture(t, () => {})
  const project = join(cwd, '.agents/playbooks/patch-review')
  await cp(project, join(cwd, 'home/.agents/playbooks/patch-review'), { recursive: true })
  await rm(join(project, 'PLAYBOOK.md'))
  const exec = { agent: leader, signal: new AbortController().signal }
  const invoke = async (name, args = {}) =>
    JSON.parse(await ctx.tools.get(name, leader).execute(args, exec))
  const { entries, errors } = await invoke('playbook_list')
  assert.deepEqual(errors, [])
  assert.equal(entries.length, 1)
  assert.deepEqual(
    entries[0].layers.map((layer) => layer.source),
    ['project', 'user'],
  )
  const goal = { name: 'patch-review', goal: 'Check edits' }
  await writeFile(join(project, 'config.json'), '{"maxGoals":-1}')
  await assert.rejects(invoke('playbook_activate', goal), /maxGoals/)
  await writeFile(join(project, 'config.json'), '{"maxGoals":1}')
  assert.equal((await invoke('playbook_activate', goal)).playbook, goal.name)
  await assert.rejects(invoke('board_add_goal', { text: 'Another goal' }), /maxGoals/)
  await invoke('playbook_exit')
})

test('DSH reopens the Board only for the same root session', async (t) => {
  const { leader, ctx, cwd, ids } = await fixture(t, () => {})
  const other = await ctx.agentLoop.create('other', { provider: 'script', model: 'script' }, { cwd })
  const invoke = async (agent, name, args = {}) =>
    JSON.parse(
      await ctx.tools.get(name, agent).execute(args, { agent, signal: new AbortController().signal }),
    )
  const goal = { name: 'patch-review', goal: 'Review changes' }
  const first = await invoke(leader, 'playbook_activate', goal)
  for (const name of ['board_list', 'board_search']) {
    const { properties } = ctx.tools.get(name, leader).parameters
    for (const key of ['sender', 'role', 'before', 'after', 'limit']) assert.ok(properties[key])
    assert.ok(!properties.member)
  }
  await assert.rejects(invoke(leader, 'playbook_cover', { role: 'developer' }), /reason/)
  await assert.rejects(invoke(leader, 'playbook_cover', { role: 'developer', reason: ' ' }), /reason/)
  assert.equal((await invoke(leader, 'playbook_status')).covering, undefined)
  await invoke(leader, 'playbook_cover', { role: 'developer', reason: '  Backend unavailable  ' })
  const { post } = await invoke(leader, 'playbook_progress', { text: 'Reviewed imports' })
  await invoke(leader, 'playbook_exit')
  await invoke(other, 'playbook_activate', goal)
  assert.deepEqual((await invoke(other, 'board_list')).messages, [])
  const reopened = await invoke(leader, 'playbook_activate', goal)
  assert.notEqual(reopened.activation, first.activation)
  assert.deepEqual(
    (await invoke(leader, 'board_list')).messages.map((m) => m.id),
    [post.id],
  )
  assert.deepEqual(await invoke(leader, 'board_read', { id: post.id }), post)
  const [main] = (await invoke(leader, 'board_members')).members
  assert.equal(main.identity, 'patch-review/leader/main')
  assert.equal(main.role, 'leader')
  assert.deepEqual(ids, [])
  assert.deepEqual(
    listBoards('dsh')
      .map((board) => board.session)
      .sort(),
    [leader.id, other.id],
  )
  const saved = readBoard('dsh', leader.id, goal.name)
  assert.equal(saved.history.find((op) => op.action === 'cover').detail.reason, 'Backend unavailable')
  assert.deepEqual(saved.messages, [post])
  assert.deepEqual(
    saved.goals.map((g) => g.text),
    [goal.goal],
  )
  assert.equal(saved.activationId, reopened.activation)
})

test(
  'a native member with no writers retains shared read tools and its model preference',
  { timeout: 15000 },
  async (t) => {
    const { leader, model, settle, cwd, ids } = await fixture(t, ({ sessionId, turn, call }) => {
      if (sessionId !== 'leader') return turn === 1 ? call('board_history', {}) : undefined
      if (turn === 1)
        return call('playbook_activate', {
          name: 'patch-review',
          goal: 'Inspect patch',
        })
      if (turn === 2)
        return call('playbook_delegate', { role: 'developer', name: 'developer', task: 'Inspect' })
    })
    const directory = join(cwd, '.agents/playbooks/patch-review/roles')
    await rm(join(directory, 'developer/tools'), { recursive: true })
    await writeFile(join(directory, 'reviewer/ROLE.md'), '---\ndescription: Review\n---\nReview changes')
    await writeFile(join(directory, 'developer/config.json'), '{"harness":"dsh","model":"small"}')
    await writeFile(
      join(directory, 'developer/ROLE.md'),
      '---\ndescription: Inspect a patch\n---\nReport observations to the Leader.',
    )
    prompt(leader, 'Use patch-review')
    await settle()
    assert.equal(ids.length, 1)
    const member = model.requests.find((r) => r.sessionId === ids[0])
    assert.ok(member.tools.some((tool) => tool.name === 'playbook_ask'))
    assert.ok(!member.tools.some((tool) => tool.name === 'playbook_cover'))
    const response = model.requests.filter((r) => r.sessionId === ids[0]).at(-1)
    assert.match(JSON.stringify(response.messages.at(-1)), /patch-review\/leader\/main/)
    for (const name of [
      'board_search',
      'board_members',
      'board_goals',
      'board_history',
      'playbook_progress',
    ])
      assert.ok(member.tools.some((tool) => tool.name === name))
    assert.ok(
      !member.tools.some((tool) =>
        ['board_add_goal', 'board_complete_goal', 'playbook_resolve_loop'].includes(tool.name),
      ),
    )
    assert.ok(!member.tools.some((tool) => tool.name === 'submit-change'))
    assert.equal(member.model, 'small')
  },
)

test(
  'a missing wakeup provider rejects activation before changing the root session',
  { timeout: 15000 },
  async (t) => {
    const { leader, model, settle, ids, tools } = await fixture(
      t,
      (req) => (req.turn === 1 ? reviewScript(req) : undefined),
      undefined,
      'unused',
    )
    prompt(leader, 'Use patch-review')
    await settle()
    assert.deepEqual(ids, [])
    assert.ok(tools().includes('playbook_activate'))
    assert.ok(!tools().includes('playbook_delegate'))
    assert.deepEqual(listBoards('dsh'), [])
    assert.match(
      JSON.stringify(model.requests.at(-1).messages),
      /developer requires a local DSH spawn provider for bound Playbook tools/,
    )
  },
)

for (const scope of ['Playbook', 'role']) {
  test(
    `${scope} maxMembers=0 keeps writers and subscriptions in the Leader session`,
    { timeout: 15000 },
    async (t) => {
      const { leader, model, settle, cwd, ids, tools, ctx } = await fixture(
        t,
        ({ turn, call }) => {
          if (turn === 1) return call('playbook_activate', { name: 'patch-review', goal: 'Export' })
          if (turn === 2) return call('playbook_cover', { role: 'developer', reason: 'maxMembers=0' })
          if (turn === 3) return call('submit-change', { text: 'patch A' })
        },
        undefined,
        'unused',
      )
      const playbook = join(cwd, '.agents/playbooks/patch-review')
      if (scope === 'Playbook') await writeFile(join(playbook, 'config.json'), '{"maxMembers":0}')
      else {
        await writeFile(join(playbook, 'roles/developer/config.json'), '{"maxMembers":0}')
        await writeFile(
          join(playbook, 'roles/reviewer/config.json'),
          '{"maxMembers":0,"harness":"missing"}',
        )
      }
      const developer = join(playbook, 'roles/developer/ROLE.md')
      const definition = await readFile(developer, 'utf8')
      await writeFile(developer, definition.replace('---', '---\nskills: [patch-skill]'))
      const submit = await readFile(join(playbook, 'roles/developer/tools/submit-change.md'), 'utf8')
      await writeFile(
        join(playbook, 'roles/reviewer/tools/submit-change.md'),
        submit.replace('changes.ready', 'reviews.ready'),
      )

      prompt(leader, 'Use patch-review')
      await settle()
      const history = JSON.stringify(model.requests.at(-1).messages)
      assert.match(history, /Own the edits/)
      assert.match(history, /patch-skill/)
      assert.match(history, /Matching roles: reviewer/)
      assert.deepEqual(ids, [])
      assert.ok(tools().includes('board_add_goal'))
      assert.ok(!tools().includes('playbook_ask'))

      const exec = { agent: leader, signal: new AbortController().signal }
      const invoke = async (name, args) =>
        JSON.parse(await ctx.tools.get(name, leader).execute(args, exec))
      const added = await invoke('board_add_goal', { text: 'Check export' })
      assert.deepEqual(await invoke('board_complete_goal', added), added)
      assert.deepEqual(
        (await invoke('board_goals', {})).goals.map((g) => g.text),
        ['Export'],
      )
      assert.ok(tools().includes('playbook_resolve_loop'))
      const { post: update } = await invoke('playbook_progress', { text: 'Reviewing candidate' })
      assert.equal(update.sender, 'main')
      assert.equal(update.role, 'developer')
      const filters = { kind: 'progress', sender: 'main', role: 'developer' }
      const { messages } = await invoke('board_list', filters)
      assert.equal(messages.length, 1)
      assert.equal(messages[0].id, update.id)
      assert.match(messages[0].preview, /Reviewing candidate/)
      assert.ok(!('input' in messages[0]))
      assert.deepEqual(
        (await invoke('board_search', { ...filters, query: 'candidate' })).messages,
        messages,
      )
      assert.deepEqual((await invoke('board_list', { role: 'leader' })).messages, [])
      const writer = ctx.tools.get('submit-change', leader)
      assert.equal((await invoke('playbook_status', {})).covering, 'developer')
      await invoke('playbook_cover', { role: 'reviewer', reason: 'maxMembers=0' })
      await assert.rejects(writer.execute({ text: 'late' }, exec), /Inactive Playbook binding/)
      const post = await invoke('submit-change', { text: 'review' })
      assert.equal(post.topic, 'reviews.ready')
      assert.equal(post.role, 'reviewer')
      const page = { sender: 'main', limit: 1 }
      const latest = await invoke('board_list', page)
      assert.deepEqual(
        latest.messages.map((m) => m.id),
        [post.id],
      )
      const older = await invoke('board_list', { ...page, before: latest.before })
      assert.deepEqual(older.messages, messages)
      assert.equal(older.after, update.id)
      const newer = await invoke('board_list', { ...page, after: older.after })
      assert.deepEqual(newer.messages, latest.messages)
      assert.deepEqual(await invoke('board_read', { id: update.id }), update)
      await invoke('playbook_cover', { role: 'leader' })
      assert.equal((await invoke('playbook_status', {})).covering, undefined)
      assert.ok(!tools().includes('submit-change'))
      assert.ok(!tools().includes('approve'))
      assert.ok(tools().includes('playbook_delegate'))
      const { sections } = await ctx.systemPrompt.assemble({ agent: leader, scope: leader })
      const restored = sections.find((section) => section.name === 'teamwork').text
      assert.match(restored, /Agree on the requested outcome/)
      assert.doesNotMatch(restored, /patch-skill|Own the edits|Inspect the actual diff/)
    },
  )
}

test(
  'A native DSH member receives a reminder on the next step of its current batch',
  { timeout: 15000 },
  async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() })
    const { leader, model, settle, ids, ctx } = await fixture(t, ({ sessionId, turn, text, call }) => {
      if (sessionId === 'leader') {
        if (turn === 1) return call('playbook_activate', { name: 'patch-review', goal: 'Export' })
        if (turn === 2)
          return call('playbook_delegate', { role: 'developer', name: 'api', task: 'Build' })
        return
      }
      if (turn === 1) {
        t.mock.timers.tick(1_230_000)
        return call('board_members', {})
      }
      if (turn === 2) {
        const batch = text.match(/Current batch for playbook_progress: ([a-f0-9-]+)/)?.[1]
        return call('playbook_progress', { batch, text: 'Checked input' })
      }
    })
    prompt(leader, 'Use patch-review')
    await settle()
    assert.equal(ids.length, 1)
    const child = model.requests.filter((r) => r.sessionId === ids[0])
    assert.equal(child.length, 3)
    const reminders = (request) =>
      request.messages.filter(
        (m) => m.source?.kind === 'teamwork' && JSON.stringify(m).includes('Playbook heartbeat'),
      )
    assert.equal(reminders(child[1]).length, 1)
    assert.equal(reminders(model.requests.filter((r) => r.sessionId === 'leader').at(-1)).length, 1)
    const exec = { agent: leader, signal: new AbortController().signal }
    const result = JSON.parse(
      await ctx.tools.get('board_list', leader).execute({ kind: 'progress' }, exec),
    )
    assert.equal(result.messages.length, 1)
    assert.equal(result.messages[0].sender, 'developer@api')
    assert.equal(result.messages[0].role, 'developer')
    assert.match(result.messages[0].preview, /Checked input/)
  },
)

test('DSH delivers an answer once before the next child step without another turn', async (t) => {
  const { leader, model, settle, ids, ctx } = await fixture(t, (req) => {
    if (req.sessionId === 'leader') return req.turn <= 2 ? reviewScript(req) : undefined
    if (req.turn === 1) return req.call('playbook_ask', { question: 'Which time zone?' })
    if (req.turn === 2) return req.call('board_members', {})
  })
  ctx.on('agent/pre-step', async ({ agent, step, signal }, next) => {
    if (agent !== leader && step === 2) {
      const exec = { agent: leader, signal }
      const status = JSON.parse(await ctx.tools.get('playbook_status', leader).execute({}, exec))
      const questionId = Object.keys(status.questions)[0]
      await ctx.tools.get('playbook_answer', leader).execute({ questionId, answer: 'Use UTC' }, exec)
    }
    return next()
  })
  prompt(leader, 'Use patch-review')
  await settle()
  assert.equal(ids.length, 1)
  const child = model.requests.filter((r) => r.sessionId === ids[0])
  assert.equal(child.length, 3)
  const updates = (request) =>
    request.messages.filter(
      (m) => m.source?.kind === 'teamwork' && JSON.stringify(m).includes('Use UTC'),
    )
  assert.equal(updates(child[0]).length, 0)
  assert.equal(updates(child[1]).length, 1)
  assert.equal(updates(child[2]).length, 1)
})

test('The DSH Leader can resume one held handoff exactly once', { timeout: 15000 }, async (t) => {
  const { leader, ids, settle, ctx } = await fixture(t, (req) => {
    if (req.sessionId === 'leader') return req.turn <= 2 ? reviewScript(req) : undefined
    if (req.turn % 2 === 0 || req.turn > 9) return
    if (req.text.includes('You are developer')) return req.call('submit-change', { text: 'patch' })
    if (req.turn < 9) return req.call('request-changes', { text: 'revision' })
  })
  prompt(leader, 'Use patch-review')
  await settle()
  const exec = { agent: leader, signal: new AbortController().signal }
  const invoke = async (name, args = {}) =>
    JSON.parse(await ctx.tools.get(name, leader).execute(args, exec))
  const [loop] = (await invoke('playbook_status')).loops
  assert.equal(loop.topic, 'changes.ready')
  assert.equal(ids.length, 9)
  const resume = () => invoke('playbook_resolve_loop', { id: loop.id, action: 'resume' })
  assert.deepEqual((await resume()).loops, [])
  await settle()
  assert.equal(ids.length, 10)
  assert.equal(ids.at(-1), ids[1])
  await assert.rejects(resume(), /UNKNOWN_LOOP/)
})

test('returning to Leader releases temporary subscription routing', { timeout: 15000 }, async (t) => {
  const { leader, settle, ctx, ids } = await fixture(t, ({ turn, call, sessionId }) => {
    if (sessionId !== 'leader') return
    if (turn === 1) return call('playbook_activate', { name: 'patch-review', goal: 'Export' })
    if (turn === 2) return call('playbook_cover', { role: 'reviewer', reason: 'Backend unavailable' })
  })
  prompt(leader, 'Use patch-review')
  await settle()
  const guidance = async () => {
    const { sections } = await ctx.systemPrompt.assemble({ agent: leader, scope: leader })
    return sections.find((section) => section.name === 'teamwork').text
  }
  assert.match(await guidance(), /Board wakeups: changes.ready/)
  await ctx.tools
    .get('playbook_cover', leader)
    .execute({ role: 'leader' }, { agent: leader, signal: new AbortController().signal })
  assert.doesNotMatch(await guidance(), /Board wakeups: changes.ready/)
  await ctx.tools
    .get('playbook_delegate', leader)
    .execute(
      { role: 'reviewer', name: 'reviewer', task: 'Review' },
      { agent: leader, signal: new AbortController().signal },
    )
  await settle()
  assert.equal(ids.length, 1)
  assert.doesNotMatch(await guidance(), /Board wakeups: changes.ready/)
})

for (const mode of ['reusable', 'no persistence', 'unavailable', 'delivery rejected']) {
  test('DSH routes answers by member ID, session mode ' + mode, { timeout: 15000 }, async (t) => {
    const { leader, model, settle, ids, ctx } = await fixture(
      t,
      ({ sessionId, turn, text, messages, call }) => {
        if (sessionId === 'leader') {
          if (turn === 1) return call('playbook_activate', { name: 'patch-review', goal: 'Export' })
          if (turn === 2) return call('board_add_goal', { text: 'Choose time zone' })
          if (turn === 3)
            return call('playbook_delegate', { role: 'developer', name: 'api', task: 'Build API' })
          if (messages.at(-1).source?.kind === 'user' && text.includes('Use UTC')) {
            const questionId = text.match(/asks \[([a-f0-9-]+)\]/)?.[1]
            return call('playbook_answer', { questionId, answer: 'Use UTC' })
          }
        } else if (!text.includes('Leader answer')) {
          if (turn === 1) return call('board_members', {})
          if (turn === 2) return call('board_goals', {})
          if (turn === 3) {
            const batch = text.match(/Current batch for playbook_progress: ([a-f0-9-]+)/)?.[1]
            return call('playbook_progress', { batch, text: 'Checked date formats' })
          }
          if (turn === 4) return call('playbook_ask', { question: 'Which time zone?' })
        }
      },
      undefined,
      'spawn',
      mode !== 'no persistence',
    )
    let retired
    ctx.on('subagent/start', ({ id }) => {
      const agent = ctx.agents.get(id)
      retired ??= { agent, writer: ctx.tools.get('submit-change', agent) }
    })
    prompt(leader, 'Use patch-review')
    await settle()
    assert.equal(ids.length, 1)
    const child = model.requests.filter((r) => r.sessionId === ids[0]).at(-1)
    const history = JSON.stringify(child.messages)
    assert.match(history, /You are developer@api/)
    assert.match(history, /lastWakeAt/)
    assert.match(history, /Choose time zone/)
    assert.doesNotMatch(history, /Fresh session for/)
    assert.match(history, /createdAt/)
    const leaderText = () =>
      JSON.stringify(model.requests.filter((r) => r.sessionId === 'leader').at(-1).messages)
    assert.match(leaderText(), /developer@api asks/)
    if (mode === 'no persistence') assert.match(leaderText(), /fresh DSH session for each batch/)
    if (mode === 'unavailable' || mode === 'delivery rejected') {
      t.mock.method(ctx.subagents, 'sendMessage', async () => {
        throw new SubagentError(
          'Delivery failed',
          mode === 'unavailable' ? 'NOT_RESUMABLE' : 'UNAUTHORIZED',
        )
      })
    }
    prompt(leader, 'Use UTC')
    await settle()
    if (mode === 'delivery rejected') {
      assert.equal(ids.length, 1)
      assert.match(leaderText(), /developer@api failed.*Delivery failed/)
      return
    }
    assert.equal(ids.length, 2)
    assert.equal(ids[0] === ids[1], mode === 'reusable')
    if (mode === 'unavailable') assert.match(leaderText(), /could not resume/)
    const answer = JSON.stringify(model.requests.filter((r) => r.sessionId === ids[1]).at(-1).messages)
    assert.match(answer, /You are developer@api/)
    assert.match(answer, /Leader answer.*Use UTC/)
    if (mode !== 'reusable') {
      await assert.rejects(
        retired.writer.execute(
          { text: 'late change' },
          { agent: retired.agent, signal: new AbortController().signal },
        ),
        /Inactive Playbook binding/,
      )
      assert.match(answer, /Fresh session for developer@api/)
      assert.match(answer, /Your latest progress: board_read/)
      assert.doesNotMatch(answer, /Checked date formats/)
      assert.doesNotMatch(answer, /Build API/)
    } else assert.doesNotMatch(answer, /Fresh session for/)
  })
}

test('Leader sees a failure when an external adapter skips MCP setup', { timeout: 20000 }, async (t) => {
  const { leader, model, settle, ids } = await fixture(
    t,
    (req) => (req.turn <= 2 ? reviewScript(req) : undefined),
    [process.execPath, fileURLToPath(new URL('./acp-fixture.mjs', import.meta.url)), '--no-mcp'],
  )
  prompt(leader, 'Use patch-review')
  await settle()
  assert.equal(ids.length, 1)
  assert.match(
    JSON.stringify(model.requests.at(-1).messages),
    /developer failed.*without initializing the Teamwork MCP tools/,
  )
})

test('DSH runs two independent review rounds with no Leader relay', { timeout: 15000 }, async (t) => {
  const { leader, model, ids, tools, settle, errors } = await fixture(t, reviewScript)
  prompt(leader, 'Use patch-review to add dates')
  await settle()
  const calls = model.requests.filter((r) => r.sessionId === 'leader')
  assert.deepEqual(errors, [])
  assert.equal(
    ids.length,
    4,
    JSON.stringify(
      model.requests.map((o) => [o.sessionId, JSON.stringify(o.messages.at(-1)).slice(-500)]),
    ),
  )
  assert.notEqual(ids[0], ids[1])
  assert.deepEqual(ids.slice(0, 2), ids.slice(2))
  assert.equal(calls.length, 5, JSON.stringify(calls.map((o) => o.messages.at(-1))))
  assert.match(JSON.stringify(calls[0].messages), /Implement a small patch/)
  assert.doesNotMatch(JSON.stringify(calls[0].messages), /Own the edits/)
  assert.match(JSON.stringify(calls[3].messages), /All members are idle/)
  assert.match(
    JSON.stringify(model.requests.filter((r) => r.sessionId === ids[1]).at(-1).messages),
    /patch B/,
  )
  assert.ok(tools().includes('playbook_delegate'))
  assert.ok(tools().includes('board_read'))
  assert.ok(!tools().includes('board_post'))
  prompt(leader, 'Exit playbook')
  await leader.whenIdle()
  assert.ok(tools().includes('playbook_activate'))
  assert.ok(!tools().includes('playbook_delegate'))
  assert.ok(!tools().includes('board_read'))
})
test(
  'a user decision returns to the original developer session without a continue prompt',
  { timeout: 15000 },
  async (t) => {
    const { leader, model, ids, settle } = await fixture(
      t,
      ({ sessionId, turn, text, call, messages }) => {
        if (sessionId === 'leader') {
          if (turn === 1)
            return call('playbook_activate', {
              name: 'patch-review',
              goal: 'Filter by date',
            })
          if (turn === 2)
            return call('playbook_delegate', { role: 'developer', name: 'developer', task: 'Implement' })
          const last = messages.at(-1)
          if (last.source?.kind === 'user' && text.includes('UTC')) {
            const questionId = text.match(/asks \[([a-f0-9-]+)\]/)?.[1]
            return call('playbook_answer', { questionId, answer: 'Use UTC' })
          }
        } else if (turn === 1) return call('playbook_ask', { question: 'Which time zone?' })
      },
    )
    prompt(leader, 'Use patch-review')
    await settle()
    assert.equal(ids.length, 1)
    assert.match(
      JSON.stringify(model.requests.filter((r) => r.sessionId === 'leader').at(-1).messages),
      /Which time zone/,
    )
    prompt(leader, 'UTC')
    await settle()
    assert.deepEqual(ids, [ids[0], ids[0]])
    const last = model.requests.filter((r) => r.sessionId === ids[0]).at(-1)
    assert.match(JSON.stringify(last.messages), /Leader answer.*Use UTC/)
    assert.ok(!last.tools.some((x) => x.name === 'playbook_delegate'))
    assert.ok(last.tools.some((x) => x.name === 'playbook_ask'))
  },
)

test(
  'external developer uses one ACP session across two MCP review rounds',
  { timeout: 20000 },
  async (t) => {
    const { leader, model, ids, settle } = await fixture(t, reviewScript, [
      process.execPath,
      fileURLToPath(new URL('./acp-fixture.mjs', import.meta.url)),
    ])
    prompt(leader, 'Use patch-review')
    await settle()
    const requests = model.requests
    assert.equal(ids.length, 4, JSON.stringify(requests.at(-1).messages.slice(-3)))
    assert.equal(ids[1], ids[3])
    assert.equal(requests.filter((r) => r.sessionId === ids[0] || r.sessionId === ids[2]).length, 0)
    assert.match(
      JSON.stringify(requests.filter((r) => r.sessionId === ids[1]).at(-1).messages),
      /patch B/,
    )
    assert.match(
      JSON.stringify(requests.filter((r) => r.sessionId === 'leader').at(-1).messages),
      /Published patch B/,
    )
    prompt(leader, 'Exit playbook')
    await settle()
  },
)

test('Leader can retry after an ACP handshake failure', { timeout: 20000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'teamwork-retry-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { leader, model, settle } = await fixture(
    t,
    (request) => {
      if (request.sessionId === 'leader' && request.turn > 2) {
        if (request.messages.at(-1).source?.kind === 'user' && request.text.includes('Retry now'))
          return request.call('playbook_delegate', {
            role: 'developer',
            name: 'developer',
            task: 'Retry implementation',
          })
        return
      }
      return reviewScript(request)
    },
    [
      process.execPath,
      fileURLToPath(new URL('./acp-fixture.mjs', import.meta.url)),
      join(dir, 'attempt'),
    ],
  )
  prompt(leader, 'Use patch-review')
  await settle()
  assert.match(JSON.stringify(model.requests.at(-1).messages), /ACP member failed/)
  prompt(leader, 'Retry now')
  await settle()
  const review = model.requests.filter((r) => r.sessionId !== 'leader').at(-1)
  assert.match(JSON.stringify(review?.messages ?? []), /patch B/)
})

test(
  'reopening DSH rebinds a saved member only when new work arrives',
  { timeout: 15000 },
  async (t) => {
    const { leader, ctx, ids, settle, model } = await fixture(t, () => {})
    const invoke = async (name, args = {}) =>
      JSON.parse(
        await ctx.tools
          .get(name, leader)
          .execute(args, { agent: leader, signal: new AbortController().signal }),
      )
    const goal = { name: 'patch-review', goal: 'Verify sessions' }
    const task = { role: 'developer', name: 'api', task: 'Inspect' }
    await invoke('playbook_activate', goal)
    await invoke('playbook_delegate', task)
    await settle()
    assert.equal(ids.length, 1)
    await invoke('playbook_exit')
    assert.deepEqual((await invoke('playbook_list')).boards, ['patch-review'])
    await invoke('playbook_activate', goal)
    assert.equal(ids.length, 1)
    await invoke('playbook_delegate', { ...task, task: 'Check prior results' })
    await settle()
    assert.deepEqual(ids, [ids[0], ids[0]])
    const last = model.requests.filter((r) => r.sessionId === ids[0]).at(-1)
    assert.ok(last.tools.some((tool) => tool.name === 'submit-change'))
    assert.equal(last.model, 'script')
    assert.match(JSON.stringify(last.messages), /Check prior results/)
    assert.doesNotMatch(JSON.stringify(last.messages), /Fresh session/)
    await invoke('playbook_exit')
  },
)

test('DSH 0.4 connects a message-only ACP seat', { timeout: 20000 }, async (t) => {
  const { leader, ctx, cwd, settle, tools } = await fixture(t, () => {}, [
    process.execPath,
    fileURLToPath(new URL('./acp-fixture.mjs', import.meta.url)),
  ])
  await cp('examples/messages/patch-review', join(cwd, '.agents/playbooks/patch-review'), {
    recursive: true,
  })
  const invoke = async (name, args = {}) =>
    JSON.parse(
      await ctx.tools
        .get(name, leader)
        .execute(args, { agent: leader, signal: new AbortController().signal }),
    )
  await invoke('playbook_activate', { name: 'patch-review', goal: 'check' })
  assert.ok(!tools().includes('playbook_delegate'))
  const { message } = await invoke('board_send_message', {
    receivers: ['developer'],
    content: 'inspect',
  })
  await new Promise((resolve) => setImmediate(resolve))
  await settle()
  const { messages } = await invoke('read_messages', { receiver: 'main' })
  assert.equal(messages[0]?.preview, 'checked', JSON.stringify(await invoke('playbook_status')))
  assert.equal(
    (await invoke('read_messages', { ids: [messages[0].id] })).messages[0].replyTo,
    message.id,
  )
  await invoke('playbook_exit')
})
