import { z } from 'zod'
import {
  discover,
  loadPlaybook,
  PlaybookError,
  readStoredMessages,
  resolvePost,
  validateMessageInput,
  resolveAddress,
  roleInstructions,
  type Teamwork,
  type BoardBinding,
  type Playbook,
  type BoardQuery,
  type MessageInput,
} from '@compforge/teamwork'
import { goalWrite, messageTools } from './messages.js'

const boardTools = messageTools.map((tool) => ({
  ...tool,
  description:
    tool.description +
    (tool.name === 'read_members' || tool.name === 'read_goals'
      ? ' As Leader, omit playbook to inspect all teams or specify playbook for one team.'
      : ' Select one Board with playbook.') +
    (tool.name === 'post_message'
      ? ' Address playbook/role or playbook/role/member to select the Board automatically.'
      : '') +
    (tool.name === 'read_members' ? ' Set includeInstructions to read Leader guidance.' : ''),
  inputSchema: tool.inputSchema.extend({
    playbook: z.string().trim().min(1).optional(),
    ...(tool.name === 'read_members' ? { includeInstructions: z.boolean().optional() } : {}),
  }),
}))

const waitTool = {
  name: 'wait_updates',
  description:
    'Wait for updates across all teams in this Main Session. Call without arguments when only required work remains. Process updated notices, reassess on timeout, verify results on idle or end this turn on yield. Use seconds: 0 for an immediate check.',
  inputSchema: z.strictObject({ seconds: z.number().int().min(0).max(45).optional() }),
}

const removeTool = {
  name: 'remove_member',
  description:
    'Remove a member by exact local ID from read_members. Main cannot be removed. Queued or running members require force. Verify prior effects and shutdown before replacing interrupted or faulted work.',
  inputSchema: z.strictObject({
    playbook: z.string().trim().min(1),
    member: z.string().trim().min(1),
    force: z.boolean().optional(),
  }),
}

export const leaderTools = [...boardTools, waitTool, removeTool]

/** @spec A Leader can inspect all teams without acquiring a writer. Only writes bind a Board.
 * @case id=mixed-post,desc=receivers on different Boards,expect=no publication or member launch
 * @link docs/board.md#共享上下文与工具
 */
export class LeaderBoards {
  private readonly opening = new Map<string, Promise<BoardBinding>>()
  constructor(
    readonly team: Teamwork,
    readonly cwd: string,
    private readonly open: (pb: Playbook, signal: AbortSignal) => Promise<BoardBinding>,
    private readonly instructions: (run: BoardBinding) => string,
  ) {}
  private async activate(definition: Playbook, signal: AbortSignal) {
    signal.throwIfAborted()
    const pb = definition.name
    const live = this.team.boards.get(pb)
    if (live) return live
    let pending = this.opening.get(pb)
    if (!pending) {
      pending = this.open(definition, signal).finally(() => this.opening.delete(pb))
      this.opening.set(pb, pending)
    }
    return pending
  }
  private async definition(name: string) {
    const entry = (await discover(this.cwd)).entries.find((e) => e.name === name)
    if (!entry) throw new Error('Playbook unavailable. See playbook_list.')
    return loadPlaybook(entry)
  }
  private async directory(playbook?: string, includeInstructions?: boolean) {
    const { boards } = this.team
    const catalog = await discover(this.cwd)
    const names = playbook
      ? [playbook]
      : [...new Set([...boards.names(), ...catalog.entries.map((e) => e.name)])]
    const teams = await Promise.all(
      names.map(async (name) => {
        const binding = boards.get(name)
        const entry = catalog.entries.find((e) => e.name === name)
        let pb = binding?.playbook
        let warning: string | undefined
        if (!pb && entry) {
          try {
            pb = await loadPlaybook(entry)
          } catch (error) {
            if (playbook) throw error
            warning = String(error)
          }
        }
        const run = boards.get(name)
        const status = run?.status()
        const saved = status ? undefined : boards.snapshot(name)
        if (!pb && !saved && !warning) throw new Error('Playbook unavailable. See playbook_list.')
        const members = status?.members ?? saved?.members ?? []
        const roles =
          status?.roles ??
          (pb
            ? [pb.leader, ...pb.roles.values()].map((role) => ({
                id: role.id,
                description: role.description,
                watch: role.watch,
                assigned: role === pb.leader ? 1 : members.filter((m) => m.role === role.id).length,
                maxMembers: role === pb.leader ? 1 : role.config.maxMembers,
              }))
            : [])
        run?.board.reviewMembers('main')
        return {
          playbook: name,
          warning,
          activation: status?.activation,
          maxGoals: pb && (pb.config.maxGoals ?? 5),
          maxMembers: pb?.config.maxMembers,
          goal: status?.goal ?? saved?.goals[0]?.text,
          instructions: includeInstructions
            ? run
              ? this.instructions(run)
              : pb && [roleInstructions(pb, pb.leader), pb.leader.instructions].join('\n\n')
            : undefined,
          roles: roles.map((role) => ({ ...role, identity: name + '/' + role.id })),
          members,
        }
      }),
    )
    if (teams.length === 1) return teams[0]!
    return {
      teams: teams.map(({ roles, members, ...info }) => info),
      roles: teams.flatMap((t) => t.roles),
      members: teams.flatMap((t) => t.members),
    }
  }
  async call(name: string, raw: unknown, signal: AbortSignal): Promise<object> {
    signal.throwIfAborted()
    if (name === waitTool.name) {
      const { seconds = 45 } = waitTool.inputSchema.parse(raw)
      return this.team.wait(signal, seconds)
    }
    if (name === removeTool.name) {
      const { playbook, member, force } = removeTool.inputSchema.parse(raw)
      const { boards } = this.team
      let run = boards.get(playbook)
      if (!run) {
        if (member === 'main') throw new Error('Cannot remove main')
        if (!boards.snapshot(playbook)?.members.some((m) => m.id === member))
          throw PlaybookError.unknownMember(member)
        run = await this.activate(await this.definition(playbook), signal)
      }
      signal.throwIfAborted()
      return run.removeMember('main', member, force)
    }
    const tool = boardTools.find((t) => t.name === name)!
    const { playbook, includeInstructions, ...input } = tool.inputSchema.parse(raw) as {
      playbook?: string
      includeInstructions?: boolean
      [key: string]: unknown
    }
    const { boards, scope } = this.team
    if (name === 'read_members') return this.directory(playbook, includeInstructions)
    if (name === 'read_goals') {
      if (playbook && !boards.get(playbook) && !boards.snapshot(playbook))
        await this.definition(playbook)
      const goals = (playbook ? [playbook] : boards.names()).flatMap(
        (pb) => boards.get(pb)?.board.goals('main') ?? boards.snapshot(pb)?.goals ?? [],
      )
      return { goals: goals.sort((a, b) => a.createdAt.localeCompare(b.createdAt)) }
    }
    const envelope = name === 'post_message' ? resolvePost(input as MessageInput, playbook) : undefined
    let pb = envelope?.playbook ?? playbook
    if (!pb) {
      const names = boards.names()
      if (names.length === 1) pb = names[0]
    }
    if (!pb) throw new Error('Specify playbook or a qualified receiver to select one Board')
    const live = boards.get(pb)
    if (name === 'read_messages') {
      const { ids, ...query } = input as BoardQuery & { ids?: string[] }
      if (ids && Object.keys(query).length) throw new Error('Use ids alone')
      for (const key of ['sender', 'receiver', 'role'] as const) {
        const value = query[key]
        if (value?.includes('/')) {
          const target = resolveAddress(value, pb)
          query[key] = key === 'role' ? target.role : target.local
        }
      }
      if (live) return tool.call({ run: live, id: 'main' }, ids ? { ids } : query)
      if (scope && boards.names().includes(pb)) return readStoredMessages(scope, pb, query, ids)
      await this.definition(pb)
      if (ids) throw new Error('Unknown message')
      return { messages: [] }
    }
    if (name === 'write_goal') {
      const { id } = goalWrite(input)
      if (id !== undefined) {
        if (!playbook) throw new Error('Copy playbook and id from read_goals')
        if (!live && !boards.snapshot(pb)?.goals.some((g) => g.id === id))
          throw PlaybookError.unknownGoal()
      }
    }
    const args = envelope?.input ?? input
    if (live) return tool.call({ run: live, id: 'main' }, args)
    const definition = await this.definition(pb)
    signal.throwIfAborted()
    const existing = boards.get(pb)
    if (existing) return tool.call({ run: existing, id: 'main' }, args)
    if (envelope) {
      validateMessageInput(envelope.input)
      if (envelope.input.replyTo && !boards.snapshot(pb)) throw new Error('Unknown message')
      for (const address of envelope.input.receivers ?? []) {
        if (address !== 'main' && !definition.roles.has(address.split('@')[0]!))
          throw PlaybookError.unknownMember(address)
      }
    }
    const run = await this.activate(definition, signal)
    signal.throwIfAborted()
    const result = tool.call({ run, id: 'main' }, args)
    return {
      playbook: pb,
      activation: run.id,
      instructions: this.instructions(run),
      warnings: run.playbook.warnings,
      ...result,
    }
  }
}
