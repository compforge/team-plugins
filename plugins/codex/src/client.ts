import { z } from 'zod'
import {
  ExecutionUnconfirmed,
  guidance,
  type Probe,
  type ProbeResult,
  type Seat,
} from '@compforge/teamwork'
import {
  type BackendInput,
  type Backend,
  messageTools,
  memberOutput,
  ModelPreferences,
} from '@compforge/teamwork-acp'
import { AppServer, RpcError } from './app-server.js'

const tools = messageTools.filter((t) => t.name !== 'write_goal')
const dynamicTools = tools.map(({ name, description, inputSchema }) => ({
  type: 'function',
  name,
  description,
  inputSchema: z.toJSONSchema(inputSchema),
}))
const id = z.string().min(1)
const thread = z.object({
  thread: z.object({ id }),
  model: id.optional(),
  sandbox: z.object({ type: z.enum(['readOnly', 'workspaceWrite']) }),
})
const approvalPolicy = z.union([
  z.enum(['on-request', 'on-failure', 'untrusted', 'never']),
  z.object({ granular: z.record(z.string(), z.boolean()) }),
])
const approvalsReviewer = z.enum(['user', 'auto_review', 'guardian_subagent'])
const approvalConfig = z.object({
  config: z.object({
    approval_policy: approvalPolicy.nullish(),
    approvals_reviewer: approvalsReviewer.nullish(),
  }),
})
const approvalDefaults = thread.extend({ approvalPolicy, approvalsReviewer })

/** @spec Resume with the current Harness approvals even when the rollout saved different settings.
 * @why Project trust and managed requirements can change defaults that config/read leaves unset.
 * @case id=untrusted-resume,desc=unset policy in an untrusted project,expect=use Codex's effective policy
 * @link docs/harness.md#codex-app-server
 */
async function resumeApprovals(
  server: AppServer,
  cwd: string,
  model: string | undefined,
  signal: AbortSignal,
) {
  let operation = 'config/read'
  try {
    const { config } = approvalConfig.parse(
      await server.request('config/read', { cwd }, undefined, signal),
    )
    if (config.approval_policy && config.approvals_reviewer)
      return { approvalPolicy: config.approval_policy, approvalsReviewer: config.approvals_reviewer }

    // The private server already runs in cwd. An explicit cwd can persist project trust on start.
    operation = 'thread/start'
    const defaults = approvalDefaults.parse(
      await server.request('thread/start', { ephemeral: true, model }, undefined, signal),
    )
    operation = 'thread/unsubscribe'
    await server.request('thread/unsubscribe', { threadId: defaults.thread.id }, undefined, signal)
    return { approvalPolicy: defaults.approvalPolicy, approvalsReviewer: defaults.approvalsReviewer }
  } catch (error) {
    signal.throwIfAborted()
    // Config diagnostics can contain private Harness settings.
    const reason = error instanceof RpcError ? ' (RPC ' + error.code + ')' : ''
    throw new Error('Cannot resolve Codex approvals for resume during ' + operation + reason)
  }
}

const threadHealth = z.object({
  thread: z.object({ id, status: z.object({ type: z.string() }) }),
})
const modelPage = z.object({
  data: z.array(z.object({ model: id })),
  nextCursor: z.string().nullish(),
})
async function listModels(server: AppServer, signal: AbortSignal) {
  const models: string[] = []
  let cursor: string | null | undefined
  do {
    signal.throwIfAborted()
    const page = modelPage.parse(await server.request('model/list', { cursor, includeHidden: true }))
    models.push(...page.data.map((entry) => entry.model))
    cursor = page.nextCursor
  } while (cursor)
  return models
}
const turn = z.object({
  id,
  status: z.string(),
  error: z.object({ message: z.string() }).nullish(),
  items: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
})
const started = z.object({ turn })
const event = z.object({ threadId: id, turn })
const itemEvent = z.object({
  threadId: id,
  turnId: id,
  item: z.object({ type: id, text: z.string().optional() }).optional(),
})
const toolCall = z.object({ threadId: id, turnId: id, tool: id, arguments: z.unknown() })
const text = (value: string) => [{ type: 'text', text: value, text_elements: [] }]
const backend = 'codex-app-server'
const inventory = z.object({
  data: z.array(
    z.object({ name: id, pluginId: z.string().nullish(), tools: z.record(z.string(), z.unknown()) }),
  ),
  nextCursor: z.string().nullish(),
})

/** @spec Verify the effective inventory before submitting input, including on resume.
 * @case id=leader-tools,desc=Leader MCP tools still present after plugin override,expect=no turn starts
 * @link docs/harness.md#codex-app-server
 */
async function checkMemberTools(server: AppServer, threadId: string) {
  let cursor: string | null | undefined
  do {
    const page = inventory.parse(
      await server.request('mcpServerStatus/list', { threadId, cursor, detail: 'toolsAndAuthOnly' }),
    )
    for (const { name, pluginId, tools } of page.data) {
      if (
        name === 'teamwork_leader' ||
        pluginId?.startsWith('teamwork@') ||
        ('playbook_list' in tools && 'write_goal' in tools)
      )
        throw new Error(
          'Teamwork Leader tools are enabled on the member thread. Check the Codex plugin configuration.',
        )
    }
    cursor = page.nextCursor
  } while (cursor)
}

interface Active {
  id?: string
  activity: BackendInput['activity']
  quietTicks: number
  done: PromiseWithResolvers<z.infer<typeof turn>>
  output?: string
  ended?: boolean
}

/** @spec A private App Server thread receives only its bound member tools.
 * @case id=lost-response,desc=connection lost after submission,expect=block the member without replay
 * @link docs/harness.md#codex-app-server
 */
export class CodexClient implements Backend {
  readonly probes: readonly Probe[] = [{ kind: 'health', probe: (signal) => this.health(signal) }]

  // Read only the bound thread. Neither a successful RPC nor an idle thread proves task completion.
  private async health(signal: AbortSignal): Promise<ProbeResult> {
    const { server, threadId } = this
    if (!server || !threadId) return { status: 'Unknown', reason: 'ThreadUnbound' }
    const response = await server.request(
      'thread/read',
      { threadId, includeTurns: false },
      undefined,
      signal,
    )
    const { thread } = threadHealth.parse(response)
    if (thread.id !== threadId) return { status: 'Unknown', reason: 'ThreadMismatch' }
    switch (thread.status.type) {
      case 'active':
        return { status: 'True', reason: 'ThreadActive' }
      case 'idle':
        return { status: 'True', reason: 'ThreadIdle' }
      case 'systemError':
        return { status: 'False', reason: 'ThreadSystemError' }
      case 'notLoaded':
        return { status: 'Unknown', reason: 'ThreadNotLoaded' }
      default:
        return { status: 'Unknown', reason: 'UnknownThreadStatus' }
    }
  }

  private readonly preferences: ModelPreferences
  private model?: string
  private server?: AppServer
  private threadId?: string
  private active?: Active
  private closing?: Promise<void>
  constructor(
    private readonly seat: Seat,
    private readonly cwd: string,
    private readonly env?: Record<string, string>,
  ) {
    this.preferences = new ModelPreferences(seat.run.role(seat.id).config.models)
  }

  private request(method: string, params: unknown) {
    // Codex routes approvals. The member cannot answer interactive requests on the user's behalf.
    switch (method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
        return { decision: 'decline' }
      case 'item/permissions/requestApproval':
        return { permissions: {}, scope: 'turn' }
      case 'mcpServer/elicitation/request':
        return { action: 'decline', content: null }
      case 'item/tool/call':
        break
      default:
        return
    }
    let success = false
    let value: string
    try {
      const call = toolCall.parse(params)
      if (
        this.seat.run.closed ||
        this.active?.ended ||
        this.threadId !== call.threadId ||
        this.active?.id !== call.turnId
      )
        throw new Error('Inactive member turn')
      const tool = tools.find((t) => t.name === call.tool)
      if (!tool) throw new Error('Unknown member tool')
      this.active.activity('tool', tool.name)
      try {
        const output = memberOutput(this.seat, tool.call(this.seat, call.arguments))
        value = output.content[0]!.text
        success = true
      } finally {
        this.active.activity('waiting')
      }
    } catch (error) {
      value = error instanceof Error ? error.message : 'Member tool failed'
    }
    return { success, contentItems: [{ type: 'inputText', text: value }] }
  }

  private receive(method: string, params: unknown) {
    const active = this.active
    if (!active || active.ended) return
    if (method.startsWith('item/')) {
      const e = itemEvent.safeParse(params)
      if (!e.success || e.data.threadId !== this.threadId || e.data.turnId !== active.id) return
      const { item } = e.data
      if (method === 'item/completed' && item?.type === 'agentMessage' && item.text !== undefined)
        active.output = item.text
      if (
        method === 'item/started' ||
        method === 'item/completed' ||
        method.endsWith('Delta') ||
        method.endsWith('/delta')
      ) {
        const type = item?.type ?? method.split('/')[1]
        if (type && /commandExecution|fileChange|ToolCall|webSearch/.test(type))
          active.activity(method === 'item/completed' ? 'waiting' : 'tool', type)
        else active.activity('model')
      }
      return
    }
    if (method !== 'turn/started' && method !== 'turn/completed') return
    const data = event.parse(params)
    if (data.threadId !== this.threadId) return
    if (method === 'turn/started') active.id ??= data.turn.id
    if (data.turn.id !== active.id) return
    if (method === 'turn/completed') {
      active.ended = true
      active.done.resolve(data.turn)
    }
  }

  private async connect(signal: AbortSignal) {
    const { run, id } = this.seat
    const role = run.role(id)
    const server = new AppServer(
      this.cwd,
      (method, data) => this.receive(method, data),
      (method, data) => this.request(method, data),
      (error) => {
        if (this.active) this.active.done.reject(error)
        else if (this.server === server && this.threadId && !run.closed && !this.seat.signal?.aborted) {
          run.released(id, this.threadId)
          this.threadId = undefined
          this.server = undefined
          void server.close()
        }
      },
      this.env,
    )
    this.server = server
    await server.initialize()
    signal.throwIfAborted()
    const model = role.config.models
      ? this.preferences.select(await listModels(server, signal))
      : undefined
    signal.throwIfAborted()
    const previous = run.previousSession(id, backend)
    const options = {
      cwd: this.cwd,
      model,
      developerInstructions:
        guidance(
          this.seat,
          role.skills.length ? 'Use available skills: ' + role.skills.join(', ') : '',
        ) +
        '\nUse only the bound Board tools for collaboration. Finish the turn when done. Report denied permissions to main.',
    }
    let opened
    if (previous) {
      const approvals = await resumeApprovals(server, this.cwd, model, signal)
      signal.throwIfAborted()
      try {
        opened = thread.parse(
          await server.request('thread/resume', { ...options, ...approvals, threadId: previous }),
        )
        if (opened.thread.id !== previous) throw new Error('Unexpected Codex resume identity')
      } catch (error) {
        if (!(
          error instanceof RpcError &&
          error.code === -32600 &&
          error.message === 'no rollout found for thread id ' + previous
        ))
          throw error
      }
    }
    const fresh = !opened
    opened ??= thread.parse(await server.request('thread/start', { ...options, dynamicTools }))
    signal.throwIfAborted()
    this.threadId = opened.thread.id
    if (!run.canBindSession(id, backend, this.threadId))
      throw new Error('Codex thread belongs to another member')
    if (model && opened.model && opened.model !== model)
      throw new Error('Codex selected ' + opened.model + ' instead of ' + model)
    this.model = opened.model ?? model
    run.bound(id, backend, this.threadId, opened.model)
    return fresh
  }

  async run({ input, signal, ready, activity }: BackendInput) {
    signal.throwIfAborted()
    const { run, id } = this.seat
    let submitted = false
    let confirmed = false
    let timer: NodeJS.Timeout | undefined
    try {
      if (!this.server && (await this.connect(signal))) input = run.newSessionPrompt(id, input)
      signal.throwIfAborted()
      await checkMemberTools(this.server!, this.threadId!)
      signal.throwIfAborted()
      const active: Active = {
        activity(kind, name) {
          active.quietTicks = 0
          activity(kind, name)
        },
        quietTicks: 0,
        done: Promise.withResolvers(),
      }
      this.active = active
      // A disconnect can precede the turn/start response.
      void active.done.promise.catch(() => {})
      submitted = true
      const response = started.parse(
        await this.server!.request('turn/start', { threadId: this.threadId, input: text(input) }),
      )
      if (active.id && active.id !== response.turn.id) throw new Error('Unexpected Codex turn')
      active.id = response.turn.id
      ready()
      // Count observed quiet intervals. A suspended laptop wakes with one overdue tick.
      timer = setInterval(() => {
        if (++active.quietTicks >= 60) active.done.reject(new ExecutionUnconfirmed('stalled'))
      }, 30_000)
      const end = await active.done.promise
      confirmed = true
      this.active = undefined
      if (end.status !== 'completed') throw new Error(end.error?.message ?? 'Codex turn ' + end.status)
      this.preferences.lastSuccessful = this.model
      return end.items?.findLast((item) => item.type === 'agentMessage')?.text ?? active.output ?? ''
    } catch (error) {
      if (!run.closed && !signal.aborted && this.threadId) run.released(id, this.threadId)
      if (!this.closing) await this.disconnect()
      if (
        submitted &&
        !confirmed &&
        !(error instanceof RpcError || error instanceof ExecutionUnconfirmed)
      )
        throw new ExecutionUnconfirmed('disconnected')
      throw error
    } finally {
      clearInterval(timer)
      this.active = undefined
    }
  }

  async steer(input: string) {
    const expectedTurnId = this.active?.id
    if (!expectedTurnId || this.active?.ended || !this.server) return false
    try {
      const result = await this.server.request(
        'turn/steer',
        { threadId: this.threadId, expectedTurnId, input: text(input) },
        10000,
      )
      if (z.object({ turnId: id }).parse(result).turnId !== expectedTurnId)
        throw new Error('Unconfirmed steering')
      return true
    } catch (error) {
      if (
        error instanceof RpcError &&
        error.code === -32600 &&
        error.message === 'no active turn to steer'
      )
        return false
      throw error
    }
  }
  private async disconnect() {
    const server = this.server
    if (server && this.active?.id) {
      try {
        await server.request('turn/interrupt', { threadId: this.threadId, turnId: this.active.id }, 2500)
      } catch {
        /* The process may have exited or the turn already stopped. */
      }
    }
    this.server = undefined
    this.threadId = undefined
    await server?.close()
  }
  close() {
    this.closing ??= this.disconnect()
    return this.closing
  }
}
