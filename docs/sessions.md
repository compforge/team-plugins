# Binding a Team to a harness

A user who delegates a goal in Codex keeps talking to the agent in that
thread. That agent is the Leader. The user can answer a question or clarify
the scope there without opening a member session. The Leader owns the members it
delegates to, even when one member wakes another through the Board.

Hosting that conversation and running a member are separate responsibilities.
For example, selecting Codex for a DSH developer leaves the user talking to
the DSH Leader.

| Leader conversation | Where TeamRun lives | Where members run |
| --- | --- | --- |
| Codex thread | Local stdio MCP server started by the plugin | Separate Codex sessions via ACP |
| DeepSeek Harness (DSH) root | In-process Cordis plugin | Native DSH children by default, Codex via ACP for selected roles |

## Codex conversation and subagents

The target is one Codex conversation with the Leader as the parent agent and
each active member as a native Codex subagent. For example, a developer's
`changes.ready` post should start the Leader's reviewer. A second revision
should resume that reviewer under the same Leader.

The [Skill](../packages/codex/plugin/skills/teamwork/SKILL.md) guides the
current agent through discovery, activation and [waiting](architecture.md#codex-leader).
The [MCP server](../packages/codex/src/server.ts) supplies tools and owns
runtime state. It never starts a second Leader. One server can serve several
threads, so stateful calls require the Codex-supplied `_meta.threadId`.
Discovery and activation take an absolute project directory because the
server starts in the installed plugin directory. Two threads in the same
directory can lead independent Teams.

The server currently starts members through [ACP](#external-members-over-acp).
Teamwork owns their parent relationship and lifecycle. These sessions sit
outside Codex's native subagent tree. A native integration needs to preserve
the following behavior.

- Bind each child to its role before the first tool call. Give it the shared
  goal, its instructions and its own collaboration tools.
- Allow a Board event to start or resume the right child without asking the
  Leader model to forward each post. Deliver an answer to that same child.
- Observe completion and cancel owned work on exit. A late child result must
  never appear in another activation.

## The host contract

[TeamRun](../packages/core/src/runtime.ts) sees a logical member and an inbox.
The host maps the pair of activation and role to a session. This binding
lets a revision request or an answer continue work with private context
intact. A role name alone would mix unrelated conversations.

`Host.run` covers one batch through the end of the member turn. Returning
when a message is accepted would let the scheduler report idle or send the
next batch while the first turn is still running. A failed continuation must
surface to the Leader because replacing the session would lose its context.
`Host.notify` delivers a notice to the originating Leader using the host's
[turn model](architecture.md#when-the-leader-acts).

## Native DSH children

The [Cordis plugin](../packages/dsh/src/index.ts) derives the project from
the root session and installs role-specific guidance and tools. The DSH
profile selects external members by Team and role. For every remaining
member, activation requires a continuable spawn provider.

The [session adapter](../packages/dsh/src/sessions.ts) reserves and binds a
child ID before spawning because DSH can assemble the first tool set during
spawn. It awaits the initial activation result. Follow-ups address the same
ID and wait for `subagent/end`.

A restored child can also send a settlement message directly to its parent.
The adapter filters these duplicates only for its own children. If a filtered
message starts an empty parent turn, the adapter waits for that turn to end
before steering the Leader. Otherwise the notice can remain parked.

## External members over ACP

Both hosts use the [ACP session manager](../packages/acp/src/index.ts).
The host chooses the trusted adapter command. The first batch establishes a
persistent session in the project directory and supplies role instructions.
Subsequent batches reuse that handle and require the same directory. Under
DSH, the [external provider](../packages/dsh/src/codex.ts) registers each
turn with DSH so the parent can wait for it. The ACP session belongs to the
whole Team activation and survives disposal of an individual turn.

ACP carries turns to the external agent. A separate [MCP relay](../packages/acp/src/mcp.ts)
lets that agent call `team_ask` and its permitted Board tools over a private
Unix socket. The host binds the connection to one role. The Codex Leader
endpoint advertises a fixed Board tool catalog, while member endpoints
filter the tools they advertise. In both cases the Board checks the acting
role and channel on every operation.

A failed connection setup leaves no session, so an explicit reassignment
can try again. Some adapters initialize MCP during the first turn. If a turn
finishes without that handshake, Teamwork reports failure even if the member
produced output. Check the workspace before retrying because the adapter may
already have edited files.

The adapter runs locally with the invoking account's environment and its own
sandbox. DSH shell restrictions do not transfer to it. Teamwork denies ACP
permission requests. Board access controls neither file access nor shell
execution. Use trusted Teams, workspaces and commands.

## Verification

- [Codex server tests](../packages/codex/test/server.test.mjs) check thread
  isolation, questions, review rounds, wait timeouts and exit through the
  bundled MCP server.
- [DSH plugin tests](../packages/dsh/test/plugin.test.mjs) exercise native
  continuation, answers, external sessions and setup failures with a scripted
  Agent Loop.

Both suites use deterministic ACP peers. They test the session contract
without a live model account or a native Codex subagent tree.
