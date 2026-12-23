import { randomUUID } from 'node:crypto'
import {
  createAcpRuntime,
  createAgentRegistry,
  isAcpRuntimeError,
  type AcpSessionRecord,
} from 'acpx/runtime'
import {
  ExecutionUnconfirmed,
  guidance,
  type BoardBinding,
  type Seat,
  type RunInput,
  type Client,
  type ClientRegistry,
} from '@compforge/teamwork'
import { serveMember } from './mcp.js'

export { resolveHarnesses } from './harnesses.js'
export { leaderTools, LeaderBoards } from './leader.js'
export { messageTools } from './messages.js'
export { boardTools, output, memberOutput, listenMcp } from './mcp.js'

class MemberError extends Error {}

type Dispatch = (
  turn: RunInput,
  execute: (cwd: string, signal: AbortSignal) => Promise<string>,
) => Promise<string>

/** Resolve external roles when the Board opens. The host retains its own execution and cancellation boundary. */
export function registerAcpClients(
  clients: ClientRegistry,
  commands: ReadonlyMap<string, string[]>,
  run: BoardBinding,
  onError: (error: unknown) => void,
  dispatch: Dispatch,
) {
  for (const [roleId, command] of commands) {
    clients.register(
      run.playbook.roles.get(roleId)!.identity,
      ({ metadata: { id }, spec: { role } }) => {
        const skills = role.skills.length
          ? 'Check your own skill catalog for ' +
            role.skills.join(', ') +
            '. Report unavailable skills to the Leader.'
          : ''
        return acpClient({ run, id }, command, skills, onError, dispatch)
      },
    )
  }
}

async function connect(
  seat: Seat,
  cwd: string,
  command: string[],
  onError: (error: unknown) => void,
  signal: AbortSignal,
) {
  const relay = await serveMember(seat)
  const records = new Map<string, AcpSessionRecord>()
  try {
    const running = new Set<string>()
    const acp = createAcpRuntime({
      processLifecycle: {
        onSpawned({ scope, launchId }) {
          if (scope.kind === 'runtime-session') running.add(launchId)
        },
        onExit({ launchId }) {
          running.delete(launchId)
        },
      },
      cwd,
      agentRegistry: createAgentRegistry({ overrides: { teamwork: command } }),
      sessionStore: {
        async load(id) {
          return records.get(id)
        },
        async save(record) {
          records.set(record.acpxRecordId, record)
        },
      },
      mcpServers: [relay.config],
      permissionMode: 'deny-all',
      nonInteractivePermissions: 'deny',
      agentProcessEnvAllow: ['CODEX_HOME', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'],
      timeoutMs: 60000,
    })
    const close = async () => {
      try {
        await acp.shutdown?.()
      } finally {
        await relay.close()
      }
    }
    try {
      const resumeSessionId = seat.run.previousSession(seat.id, 'acp')
      const open = (resumeSessionId?: string) =>
        acp.ensureSession({
          resumeSessionId,
          sessionKey: seat.run.id + '-' + seat.id,
          agent: 'teamwork',
          mode: 'persistent',
        })
      // Only session setup can fall back. A prompt may already have changed the workspace.
      const handle = await open(resumeSessionId).catch((error) => {
        signal.throwIfAborted()
        if (!resumeSessionId) throw error
        onError(seat.id + ' could not resume ACP session: ' + diagnostic(error))
        return open()
      })
      signal.throwIfAborted()
      const model = seat.run.role(seat.id).config.model
      if (model) {
        try {
          if (!acp.setModel) throw new Error('Unsupported model selection')
          await acp.setModel({ handle, model })
        } catch (error) {
          throw new MemberError(seat.id + ' could not select ACP model ' + model, { cause: error })
        }
      }
      // ACP session/load takes the protocol ID, which can differ from the agent's own ID.
      const session = handle.backendSessionId
      seat.run.bound(seat.id, 'acp', session)
      return {
        session,
        resumed: !!resumeSessionId && session === resumeSessionId,
        close,
        // shutdown may detach a slow adapter before its process exits.
        stopped: () => running.size === 0,
        async steer(text: string, signal: AbortSignal) {
          if (!acp.steerTurn) return false
          // acpx checks authority before sending. A missing RPC response must not hold a settled turn.
          const deadline = AbortSignal.any([signal, AbortSignal.timeout(60_000)])
          const expired = Promise.withResolvers<never>()
          const expire = () => expired.reject(deadline.reason)
          deadline.addEventListener('abort', expire)
          try {
            await Promise.race([
              acp.steerTurn({ handle, text, requestId: randomUUID(), signal: deadline }),
              expired.promise,
            ])
            return true
          } catch (error) {
            if (isAcpRuntimeError(error) && error.code === 'ACP_STEERING_UNSUPPORTED') return false
            // acpx also reports ACP_TURN_NOT_ACTIVE for missing or unrecognized
            // outcomes after sending the request. Replaying could duplicate work.
            throw error
          } finally {
            deadline.removeEventListener('abort', expire)
          }
        },
        async invoke(text: string, signal: AbortSignal, batchId: string) {
          signal.throwIfAborted()
          seat.run.received(seat.id, batchId)
          const turn = acp.startTurn({
            handle,
            text,
            signal,
            mode: 'prompt',
            requestId: randomUUID(),
            timeoutMs: 1800000,
          })
          let output = ''
          for await (const event of turn.events) {
            if (
              event.type === 'text_delta' &&
              event.stream !== 'thought' &&
              event.tag !== 'agent_thought_chunk'
            )
              output += event.text
          }
          const result = await turn.result
          if (result.status === 'failed') throw new Error(result.error.message)
          if (result.status !== 'completed' || (result.stopReason && result.stopReason !== 'end_turn'))
            throw new Error('Codex stopped: ' + (result.stopReason ?? result.status))
          // Some ACP adapters start MCP servers lazily during the first turn.
          if (!relay.initialized)
            throw new MemberError(
              'ACP member finished without initializing the Teamwork MCP tools. Check adapter support before retrying.',
            )
          return output
        },
      }
    } catch (error) {
      await acp.shutdown?.().catch(onError)
      throw error
    }
  } catch (error) {
    await relay.close().catch(onError)
    throw error
  }
}

type Connection = Awaited<ReturnType<typeof connect>>

export function diagnostic(error: unknown) {
  const code = isAcpRuntimeError(error) ? error.code : error instanceof Error ? error.name : 'UNKNOWN'
  return error instanceof MemberError
    ? error.message
    : `ACP member failed (${code}). Check the adapter command, login and workspace permissions.`
}

// The host owns each turn's cancellation signal. Only the connection survives between turns.
function acpClient(
  seat: Seat,
  command: string[],
  skills: string,
  onError: (error: unknown) => void,
  dispatch: Dispatch,
): Client {
  const { run, id } = seat
  let session: { cwd: string; connection: Promise<Connection> } | undefined
  let steering: ((text: string) => Promise<boolean>) | undefined
  let closing: Promise<void> | undefined

  async function execute({ input, batchId }: RunInput, cwd: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const first = !session
    session ??= { cwd, connection: connect(seat, cwd, command, onError, signal) }
    if (session.cwd !== cwd) throw new Error('Workspace changed during ACP assignment')
    const client = await session.connection.catch((error) => {
      session = undefined
      throw error
    })
    try {
      signal.throwIfAborted()
      let prompt = input
      if (first) {
        prompt =
          guidance(seat, skills) +
          '\nUse only the assigned teamwork MCP connection for collaboration. Do not create another Playbook. Report denied permissions or missing tools.\n\n' +
          input
        if (!client.resumed) prompt = run.newSessionPrompt(id, prompt)
      }
      steering = (text) => client.steer(text, signal)
      return await client.invoke(prompt, signal, batchId)
    } catch (error) {
      // A failed turn may have acted. Only a later batch can open a new connection.
      steering = undefined
      if (!run.closed) {
        if (client.session) run.released(id, client.session)
        session = undefined
        closing = client.close()
        try {
          await closing
        } catch (shutdownError) {
          onError(shutdownError)
          throw new ExecutionUnconfirmed('shutdown-failed')
        } finally {
          closing = undefined
        }
        if (!client.stopped()) throw new ExecutionUnconfirmed('shutdown-failed')
      }
      throw new MemberError(
        diagnostic(error) + ' Check side effects before continuing. Only new work will reconnect.',
        { cause: error },
      )
    } finally {
      steering = undefined
    }
  }

  return {
    run(turn) {
      return dispatch(turn, (cwd, signal) => execute(turn, cwd, signal))
    },
    async steer(input) {
      return steering?.(input) ?? false
    },
    async close() {
      if (closing) return closing
      if (session) await (await session.connection).close()
    },
  }
}
