import { memberClient, type Backend, type BackendInput } from './inbox.js'
import { randomUUID } from 'node:crypto'
import {
  createAcpRuntime,
  createAgentRegistry,
  isAcpRuntimeError,
  isRequestedModelUnsupportedError,
  type AcpRuntime,
  type AcpRuntimeHandle,
  type AcpSessionRecord,
} from 'acpx/runtime'
import {
  ExecutionUnconfirmed,
  guidance,
  type BoardBinding,
  type Seat,
  type ClientRegistry,
  type ResolvedHarness,
} from '@compforge/teamwork'
import { ModelPreferences } from './models.js'
import { serveMember } from './mcp.js'

export { ModelPreferences, memberClient, type Backend, type BackendInput }

export { installedAdapters } from './harnesses.js'
export { leaderTools, LeaderBoards } from './leader.js'
export { messageTools } from './messages.js'
export { output, memberOutput } from './mcp.js'

class MemberError extends Error {}

type Dispatch = (
  turn: BackendInput,
  execute: (cwd: string, signal: AbortSignal) => Promise<string>,
) => Promise<string>

/** Resolve external roles when the Board opens. The host retains its own execution and cancellation boundary. */
export function registerAcpClients(
  clients: ClientRegistry,
  harnesses: ReadonlyMap<string, ResolvedHarness>,
  run: BoardBinding,
  onError: (error: unknown) => void,
  dispatch: Dispatch,
) {
  for (const [roleId, harness] of harnesses) {
    if (harness.backend !== 'acp') continue
    clients.register(
      run.playbook.roles.get(roleId)!.identity,
      ({ metadata: { id }, spec: { role }, signal }, observer) => {
        const skills = role.skills.length
          ? 'Check your own skill catalog for ' +
            role.skills.join(', ') +
            '. Report unavailable skills to the Leader.'
          : ''
        return memberClient(observer, acpClient({ run, id, signal }, harness, skills, onError, dispatch))
      },
    )
  }
}

async function selectModel(
  acp: AcpRuntime,
  handle: AcpRuntimeHandle,
  candidates: readonly string[],
  signal: AbortSignal,
  onError: (error: unknown) => void,
) {
  // With no preferences this lookup is only for observation. Never gate work on it.
  const status = await acp.getStatus?.({ handle, signal }).catch((error) => {
    if (candidates.length) throw error
    onError('ACP model observation unavailable: ' + diagnostic(error))
    return undefined
  })
  signal.throwIfAborted()
  const catalog = status?.models
  if (!candidates.length) return catalog?.currentModelId
  for (const model of candidates) {
    signal.throwIfAborted()
    if (model === catalog?.currentModelId) return model
    if (!acp.setModel) continue
    const available = catalog?.availableModelIds
    if (available?.length && !available.includes(model)) continue
    try {
      await acp.setModel({ handle, model })
      return model
    } catch (error) {
      if (isRequestedModelUnsupportedError(error) && error.reason === 'unadvertised-model') continue
      throw new MemberError('ACP model selection failed for ' + model + ': ' + diagnostic(error), {
        cause: error,
      })
    }
  }
  throw new MemberError('could not select ACP model ' + candidates.join(', '))
}

async function connect(
  seat: Seat,
  cwd: string,
  harness: Extract<ResolvedHarness, { backend: 'acp' }>,
  onError: (error: unknown) => void,
  signal: AbortSignal,
  preferences: ModelPreferences,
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
      agentRegistry: createAgentRegistry({ overrides: { teamwork: harness.command } }),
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
      agentProcessEnv: harness.env,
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
      const model = await selectModel(acp, handle, preferences.candidates, signal, onError)
      // ACP session/load takes the protocol ID, which can differ from the agent's own ID.
      const session = handle.backendSessionId
      signal.throwIfAborted()
      seat.signal?.throwIfAborted()
      seat.run.bound(seat.id, 'acp', session, model)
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
        async invoke(text: string, signal: AbortSignal, input: BackendInput) {
          signal.throwIfAborted()
          const turn = acp.startTurn({
            handle,
            text,
            signal,
            mode: 'prompt',
            requestId: randomUUID(),
            timeoutMs: 1800000,
          })
          input.ready()
          let output = ''
          for await (const event of turn.events) {
            if (event.type === 'text_delta') input.activity('model')
            if (event.type === 'tool_call')
              input.activity(
                event.status === 'completed' || event.status === 'failed' ? 'waiting' : 'tool',
                event.kind,
              )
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
          preferences.lastSuccessful = model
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
  harness: Extract<ResolvedHarness, { backend: 'acp' }>,
  skills: string,
  onError: (error: unknown) => void,
  dispatch: Dispatch,
): Backend {
  const { run, id } = seat
  const preferences = new ModelPreferences(run.role(id).config.models)
  let session: { cwd: string; connection: Promise<Connection> } | undefined
  let steering: ((text: string) => Promise<boolean>) | undefined
  let closing: Promise<void> | undefined

  async function execute(turn: BackendInput, cwd: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const first = !session
    session ??= { cwd, connection: connect(seat, cwd, harness, onError, signal, preferences) }
    if (session.cwd !== cwd) throw new Error('Workspace changed during ACP assignment')
    const client = await session.connection.catch((error) => {
      session = undefined
      throw error
    })
    try {
      signal.throwIfAborted()
      let prompt = turn.input
      if (first) {
        prompt =
          guidance(seat, skills) +
          '\nUse only the assigned teamwork MCP connection for collaboration. Do not create another Playbook. Report denied permissions or missing tools.\n\n' +
          turn.input
        if (!client.resumed) prompt = run.newSessionPrompt(id, prompt)
      }
      steering = (text) => client.steer(text, signal)
      return await client.invoke(prompt, signal, turn)
    } catch (error) {
      // A failed turn may have acted. Only a later input can open a new connection.
      steering = undefined
      if (!run.closed && !seat.signal?.aborted) {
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
