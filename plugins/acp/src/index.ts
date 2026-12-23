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
  type PlaybookRun,
  type Seat,
  type RunInput,
  type RunnerRegistry,
} from '@compforge/teamwork'
import { serveMember } from './mcp.js'

export { resolveHarnesses } from './harnesses.js'
export { messageTools } from './messages.js'
export { boardTools, output, memberOutput, listenMcp } from './mcp.js'

class MemberError extends Error {}

/** Resolve external roles at activation. The host retains its own execution and cancellation boundary. */
export function registerAcpRunners(
  runners: RunnerRegistry,
  commands: ReadonlyMap<string, string[]>,
  playbookRun: PlaybookRun,
  steer: (run: PlaybookRun, id: string, input: string) => Promise<boolean>,
  dispatch: (
    memberId: string,
    turn: RunInput,
    command: string[],
    instructions: string,
  ) => Promise<string>,
) {
  for (const [roleId, command] of commands) {
    runners.register(roleId, ({ metadata: { id }, spec: { role } }) => ({
      steer: (input) => steer(playbookRun, id, input),
      run(turn) {
        const skills = role.skills.length
          ? 'Check your own skill catalog for ' +
            role.skills.join(', ') +
            '. Report unavailable skills to the Leader.'
          : ''
        const instructions =
          guidance({ run: playbookRun, id }, skills) +
          '\nUse only the assigned teamwork MCP connection for collaboration. Do not create another Playbook. Report denied permissions or missing tools.'
        return dispatch(id, turn, command, instructions)
      },
    }))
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

type Client = Awaited<ReturnType<typeof connect>>

export function diagnostic(error: unknown) {
  const code = isAcpRuntimeError(error) ? error.code : error instanceof Error ? error.name : 'UNKNOWN'
  return error instanceof MemberError
    ? error.message
    : `ACP member failed (${code}). Check the adapter command, login and workspace permissions.`
}

/** Each activation owns one persistent ACP session per member address. */
export function memberSessions(onError: (error: unknown) => void) {
  type Session = { cwd: string; client: Promise<Client>; steer?: (text: string) => Promise<boolean> }
  const clients = new Map<PlaybookRun, Map<string, Session>>()

  async function release(run: PlaybookRun) {
    const group = clients.get(run)
    if (!group) return
    clients.delete(run)
    await Promise.all(
      [...group.values()].map(async ({ client }) => {
        try {
          await (await client).close()
        } catch (error) {
          onError(error)
        }
      }),
    )
  }

  return {
    release,
    runs: () => clients.keys(),
    async steer(run: PlaybookRun, id: string, input: string) {
      return clients.get(run)?.get(id)?.steer?.(input) ?? false
    },
    async dispatch(
      run: PlaybookRun,
      memberId: string,
      command: string[],
      cwd: string,
      { input, signal: active, batchId }: RunInput,
      instructions: string,
    ) {
      active.throwIfAborted()
      let group = clients.get(run)
      if (!group) {
        group = new Map()
        clients.set(run, group)
      }
      let session = group.get(memberId)
      const first = !session
      if (!session) {
        session = { cwd, client: connect({ id: memberId, run }, cwd, command, onError, active) }
        group.set(memberId, session)
      }
      if (session.cwd !== cwd) throw new Error('Workspace changed during ACP assignment')
      const client = await session.client.catch((error) => {
        // A failed handshake never established a session. Allow explicit reassignment.
        group.delete(memberId)
        throw error
      })
      try {
        let prompt = input
        if (first) {
          prompt = instructions + '\n\n' + input
          if (!client.resumed) prompt = run.newSessionPrompt(memberId, prompt)
        }
        // DSH reuses the session across distinct per-turn cancellation signals.
        session.steer = (text) => client.steer(text, active)
        return await client.invoke(prompt, active, batchId)
      } catch (error) {
        // The adapter may already have acted. Only a later batch may reconnect.
        if (clients.has(run)) {
          if (client.session) run.released(memberId, client.session)
          group.delete(memberId)
          try {
            await client.close()
          } catch (shutdownError) {
            onError(shutdownError)
            throw new ExecutionUnconfirmed('shutdown-failed')
          }
          if (!client.stopped()) throw new ExecutionUnconfirmed('shutdown-failed')
        }
        throw new MemberError(
          diagnostic(error) + ' Check side effects before continuing. Only new work will reconnect.',
          { cause: error },
        )
      } finally {
        session.steer = undefined
      }
    },
  }
}
