import { randomUUID } from 'node:crypto'
import {
  createAcpRuntime,
  createAgentRegistry,
  isAcpRuntimeError,
  type AcpSessionRecord,
} from 'acpx/runtime'
import type { PlaybookRun, Seat } from '@compforge/teamwork'
import { serveMember } from './mcp.js'

export { resolveProfiles } from './profiles.js'
export function batchPrompt(batchId: string, input: string) {
  return 'Current batch for playbook_progress: ' + batchId + '\n' + input
}

export { boardPageHelp, boardTools, output, memberOutput, listenMcp } from './mcp.js'

class MemberError extends Error {}

async function connect(seat: Seat, cwd: string, command: string[], onError: (error: unknown) => void) {
  const relay = await serveMember(seat)
  const records = new Map<string, AcpSessionRecord>()
  try {
    const acp = createAcpRuntime({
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
      const handle = await acp.ensureSession({
        sessionKey: seat.run.id + '-' + seat.id,
        agent: 'teamwork',
        mode: 'persistent',
      })
      const model = seat.run.role(seat.id).config.model
      if (model) {
        try {
          if (!acp.setModel) throw new Error('Unsupported model selection')
          await acp.setModel({ handle, model })
        } catch (error) {
          throw new MemberError(seat.id + ' could not select ACP model ' + model, { cause: error })
        }
      }
      seat.run.bound(
        seat.id,
        'acp',
        handle.agentSessionId ?? handle.backendSessionId ?? handle.sessionKey,
      )
      return {
        close,
        async invoke(text: string, signal: AbortSignal) {
          signal.throwIfAborted()
          seat.run.received(seat.id)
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
  const clients = new Map<PlaybookRun, Map<string, { cwd: string; client: Promise<Client> }>>()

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
    async dispatch(
      run: PlaybookRun,
      memberId: string,
      command: string[],
      cwd: string,
      input: string,
      instructions: string,
      active: AbortSignal,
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
        session = { cwd, client: connect({ id: memberId, run }, cwd, command, onError) }
        group.set(memberId, session)
      }
      if (session.cwd !== cwd) throw new Error('Workspace changed during ACP assignment')
      const client = await session.client.catch((error) => {
        // A failed handshake never established a session. Allow explicit reassignment.
        group.delete(memberId)
        throw error
      })
      try {
        const prompt = first ? run.newSessionPrompt(memberId, instructions + '\n\n' + input) : input
        return await client.invoke(prompt, active)
      } catch (error) {
        // The adapter may already have acted. Only a later batch may open another session.
        if (clients.has(run)) {
          group.delete(memberId)
          await client.close().catch(onError)
        }
        throw new MemberError(
          diagnostic(error) +
            ' The next batch will start a fresh ACP session. Check side effects and supply any missing context.',
          { cause: error },
        )
      }
    },
  }
}
