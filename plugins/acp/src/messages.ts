import type { Seat } from '@compforge/teamwork'
import { z } from 'zod'

const str = z.string().min(1)
const opt = str.optional()
const kind = z.enum(['collaboration', 'progress']).optional()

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
    call: (seat: Seat, input: unknown) => {
      if (seat.run.playbook.spec !== '0.4') throw new Error('This tool requires Playbook spec 0.4')
      return invoke(seat, inputSchema.parse(input))
    },
  }
}

export const messageTools = [
  tool(
    'send_message',
    'Share content on the Board. Address member IDs or supply a watched key to request work. Only main can start new members (role or role@name). replyTo defaults to the sender. For quiet progress omit receivers, key and replyTo.',
    {
      content: str,
      kind,
      key: opt,
      receivers: z.array(str).optional(),
      task: opt,
      replyTo: opt,
    },
    ({ run, id }, args) => ({ message: run.sendMessage(id, args) }),
  ),
  tool(
    'read_messages',
    'Read full shared messages by ids, or list chronological previews with optional filters and substring query. Use before or after for another page. Reads never consume work.',
    {
      ids: z.array(str).min(1).max(50).optional(),
      kind,
      key: opt,
      sender: opt,
      receiver: opt,
      task: opt,
      role: opt,
      query: opt,
      before: opt,
      after: opt,
      limit: z.number().int().min(1).max(50).optional(),
    },
    ({ run, id }, { ids, key, ...filters }) => {
      if (ids) {
        if (key !== undefined || Object.keys(filters).length) throw new Error('Use ids alone')
        return { messages: ids.map((message) => run.readMessage(id, message)) }
      }
      const { messages, before, after } = run.board.list(id, { ...filters, topic: key })
      return {
        messages: messages.map(({ topic, ...post }) => ({ ...post, key: topic || undefined })),
        before,
        after,
      }
    },
  ),
  tool('read_members', 'List members who have joined this Board.', {}, ({ run, id }) => ({
    members: run.board.members(id),
  })),
  tool('read_goals', 'Read open goals in creation order.', {}, ({ run, id }) => ({
    goals: run.board.goals(id),
  })),
  tool(
    'write_goal',
    'Leader only. Add a goal or complete one by copying text and createdAt from read_goals. Neither wakes members.',
    {
      action: z.enum(['add', 'complete']),
      text: str,
      createdAt: opt,
    },
    ({ run, id }, { action, text, createdAt }) => {
      if (action === 'complete') {
        if (!createdAt) throw new Error('Copy createdAt from read_goals')
        return { goal: run.board.completeGoal(id, { text, createdAt }) }
      }
      if (createdAt) throw new Error('Only complete takes createdAt')
      return { goal: run.board.addGoal(id, text) }
    },
  ),
]
