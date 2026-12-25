import { messageKinds, resolveAddress, validateMessageInput, type Seat } from '@compforge/teamwork'
import { z } from 'zod'

const str = z.string().refine((value) => value.trim().length > 0, 'Expected non-empty text')
const opt = str.optional()
const kind = z.enum(messageKinds).optional()

function scopeError(playbook: string, target: string) {
  return `This member is bound to ${playbook}. Omit playbook and use local addresses for this Board. Ask the Leader to coordinate work on ${target}.`
}

function memberError(playbook: string): z.core.$ZodErrorMap {
  return (issue) => {
    if (issue.code === 'unrecognized_keys' && issue.keys.includes('playbook')) {
      const target = (issue.input as { playbook?: unknown }).playbook
      return scopeError(
        playbook,
        typeof target === 'string' && target !== playbook ? target : 'other Boards',
      )
    }
  }
}

// One schema and handler per operation for MCP and DSH. Identity always comes from the binding.
function tool<S extends z.ZodRawShape>(
  name: string,
  description: string,
  shape: S,
  invoke: (seat: Seat, args: z.infer<z.ZodObject<S>>) => object,
) {
  const inputSchema = z.strictObject(shape)
  return {
    name,
    description,
    inputSchema,
    // MCP validates before the handler. Direct callers validate inside call.
    memberSchema: (playbook: string) => z.strictObject(shape, { error: memberError(playbook) }),
    call: (seat: Seat, input: unknown) => {
      seat.signal?.throwIfAborted()
      return invoke(seat, inputSchema.parse(input, { error: memberError(seat.run.playbook.name) }))
    },
  }
}

export function goalWrite({ action, id, text }: Record<string, unknown>) {
  if (action === 'complete') {
    if (typeof id !== 'string' || text !== undefined)
      throw new Error('Complete a goal with playbook and id from read_goals, without text')
    return { action, id } as const
  }
  if (typeof text !== 'string') throw new Error('Goal upsert requires text')
  return { action: 'upsert', id: id as string | undefined, text } as const
}

export const messageTools = [
  tool(
    'post_message',
    'Post a message to the shared Board. Every member can read it. Use a role ID to reach its task owner or first member, creating the first member if needed. You can also address existing members or post a watched topic. Only main can create a new role@name. kind defaults to message. Use question for a question, answer with replyTo for a response, or progress for an update. A reply defaults to the original sender and task. Direct posts with a matching task may reach a running member. For quiet progress omit receivers, topic and replyTo.',
    {
      content: str.describe('For progress, describe your work, what is complete and any blockers.'),
      where: opt.describe(
        'Progress only. Current workspace or resource, when relevant. Omission clears the previous location.',
      ),
      kind,
      topic: opt.describe('Exact topic. The system. prefix is reserved.'),
      receivers: z.array(str).optional(),
      task: opt,
      replyTo: opt.describe('ID of a message on this Board. Required for kind answer.'),
    },
    ({ run, id }, args) => {
      validateMessageInput(args)
      for (const address of args.receivers ?? []) {
        const target = resolveAddress(address).playbook
        if (target && target !== run.playbook.name)
          throw new Error(scopeError(run.playbook.name, target))
      }
      return { message: run.sendMessage(id, args) }
    },
  ),
  tool(
    'read_messages',
    'Read full shared messages by ids, or list chronological previews with optional filters and substring query. Use before or after for another page. Reads never consume work.',
    {
      ids: z.array(str).min(1).max(50).optional(),
      kind,
      topic: opt,
      sender: opt,
      receiver: opt,
      task: opt,
      role: opt,
      query: opt,
      before: opt,
      after: opt,
      limit: z.number().int().min(1).max(50).optional(),
    },
    ({ run, id }, { ids, ...filters }) => {
      if (ids) {
        if (Object.keys(filters).length) throw new Error('Use ids alone')
        return { messages: ids.map((message) => run.readMessage(id, message)) }
      }
      return run.board.list(id, filters)
    },
  ),
  tool(
    'read_members',
    'Find responsibilities, watched topics and capacity in roles, including unassigned roles. Send to a role ID or an existing member ID. Members show phase, activity, conditions and the latest reported progress. Check its task and time. Use read_messages with progress.messageId for the full post. Silent indicates missing activity. Healthy reports a backend check. Neither proves work has stopped. Pending counts inputs awaiting backend admission. A running member can have zero pending inputs. Members see only their own team. Main also receives results and faults.',
    {},
    ({ run, id }) => run.readMembers(id),
  ),
  tool(
    'read_goals',
    'Read open goals in creation order. Members see only goals on their own Board.',
    {},
    ({ run, id }) => ({
      goals: run.board.goals(id),
    }),
  ),
  tool(
    'write_goal',
    'Leader only. Use upsert with text to create a goal. To revise an open goal, include its playbook and id from read_goals with the new text. Use complete with playbook and id after verification. Writes do not wake members.',
    {
      action: z.enum(['upsert', 'complete']),
      id: opt.describe('Open goal ID from read_goals. Omit only when creating a goal.'),
      text: opt.describe('Required for upsert. Omit for complete.'),
    },
    ({ run, id }, args) => {
      const write = goalWrite(args)
      return {
        goal:
          write.action === 'complete'
            ? run.board.completeGoal(id, write.id)
            : run.board.upsertGoal(id, write.text, write.id),
      }
    },
  ),
]
