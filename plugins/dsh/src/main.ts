import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { MainClient, type BoardBinding } from '@compforge/teamwork'

// DSH pushes directly into the root agent, so MainClient's yield behavior applies.
export class DshMainClient extends MainClient {
  constructor(
    agent: Agent,
    settling: WeakSet<Agent>,
    board: (name: string) => BoardBinding | undefined,
  ) {
    super(async ({ playbook, input, heartbeat, signal }) => {
      // DSH parks steering while an empty initial step settles.
      if (settling.has(agent)) await agent.whenIdle()
      signal.throwIfAborted()
      const run = board(playbook)
      if (!run || (heartbeat && !run.mainReminderDue)) return
      agent.steer(
        createUserMessage({
          content: [{ type: 'text', text: 'Teamwork [' + playbook + '] ' + input }],
          source: { kind: 'teamwork', activation: run.id, heartbeat },
        }),
      )
    })
  }
}
