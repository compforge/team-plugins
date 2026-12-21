# From a goal to a reviewed change

In [patch-review](../examples/patch-review/TEAM.md), the Leader assigns one
developer. The developer posts a revision. A reviewer wakes, asks for a change,
and checks the next revision. Neither agent needs the other's private history.
The Leader receives an idle notification and checks the actual evidence.

```text
User  <-->  DSH root session (Leader)
                   |
              Team activation
              /             \
        Developer         Reviewer
            |                 ^
            +-- changes.ready-+
            ^                 |
            +-- reviews.changes_requested
```

## Discovery and role selection

[The loader](../packages/core/src/loader.ts) discovers project
`.agents/teams/<name>/TEAM.md` and user `~/.agents/teams/<name>/TEAM.md`.
The prompt receives only the source, name and description. The model can
refresh the catalog with `team_list`. A name collision requires an explicit
source. `team_activate` validates the selected definition, including every
listed member, before changing the root's tools or instructions. Local
members require a continuable DSH spawn provider. An unavailable provider
blocks activation and identifies the affected member.

The current root becomes the Leader. Its original request stays in the
conversation. The shared goal is the Leader's description for members.
A member receives its own instructions, the goal and an assignment or event
reference. Each local role gets its own skill lookup. The external role asks
its own harness to check skill references. A missing skill installs nothing.

## Board contract

The [Team Spec](https://github.com/compforge/teams/blob/main/spec/agent-teams-spec.md#board)
defines `board` for both the Leader and members. The loader validates each
role before activation. Teamwork supplies the Board and routes subscriptions
for both native and external members. A Team without Board declarations can
work through explicit assignments, questions and results.

```yaml
board:
  read: [changes, reviews]
  write: [reviews]
  subscribe: [changes.ready]
```

When present, both read and write lists are required. An empty list grants no
channels in that direction. A role that omits the mapping gets no Board
tools. A subscription requires read access. Native DSH and MCP expose
`board_list`, `board_read` and subscription tools to readers, and
`board_post` to writers. Teamwork checks channel permissions on every
operation using the role bound to the session or MCP connection. These controls do not isolate
files, shell tools or other capabilities the host grants to a role.

[TeamBoard](../packages/core/src/board.ts) uses a separate in-memory
`@vercel/board` local backend per activation. A topic is exactly
`channel.event`. Each component starts with a lowercase ASCII letter and
can contain lowercase letters, digits, hyphens and underscores. The event is
stored as a label. Use `board_post` with optional `replyTo` for a reply in
the same channel. Publish stable commit IDs or patch references alongside
conclusions. `board_list` shows all declared readable channels, including empty
ones, and current topic subscriptions.
`board_read` returns up to 30 messages with a cursor. Use `after` for
subsequent updates.

A post wakes matching topic subscribers and previous authors of its thread
who can read the channel. A recipient matching both gets one notification.
The author never wakes itself. `board_subscribe` and `board_unsubscribe`
change future topic matching, independent of thread participation.
Teamwork routes its own committed writes directly. It does not watch external
boards or broadcast each agent's private session log.

## Execution and delivery

[TeamRun](../packages/core/src/runtime.ts) holds a queue per member. Idle
members start on demand. A busy member processes pending messages together
after the current assignment settles. Different roles can run concurrently
within DSH's capacity. The first version admits 32 member dispatches per
activation. Exhaustion pauses further dispatch and notifies the Leader.
Failed dispatches are reported through `team_status` and a Leader notification.
Retry explicitly after inspecting side effects. Two separate posts with
identical text are two events.

`team_ask` creates a question with a unique ID. The Leader can resolve it
from evidence or ask the user. `team_answer` queues the answer for the
original role once. The Leader decides when and how to relay a user decision.
An outstanding question suppresses generic idle reminders. Idle means the
Leader should reassess progress. The runtime has no built-in review gate.

[The DSH adapter](../packages/dsh/src/sessions.ts) reserves the child session
ID before spawn so even the first model call gets the correct tools. It uses
caller delivery for the initial activation. DSH 0.3.0-rc.4 restores a cold
child with parent delivery. The plugin filters those duplicate settlement
messages only for its own children and waits for the empty turn boundary
before waking the Leader. A failed resume is reported, never silently
replaced with a new session.

[The optional Codex provider](../packages/dsh/src/codex.ts) registers each
turn as a DSH external activation so the host can wait for it. An acpx
persistent session is shared across that role's turns. Its process receives
a [stdio MCP relay](../packages/acp/src/mcp.ts) for one role, connected to a
private Unix socket in a temporary directory. The external adapter runs on
the local machine with the privileges of the invoking OS account. Use trusted
Team definitions and commands. DSH shell sandbox settings do not carry over.
The adapter gets 60 seconds for setup and a 30-minute turn timeout.
MCP initialization can happen during the first ACP turn. If the adapter
completes that turn without initializing Teamwork tools, the Leader receives
a failure. Inspect any side effects before retrying. No interactive ACP
permission bridge is implemented.

`team_exit` aborts pending work, interrupts owned sessions and closes the
Board. A new activation gets a new identity. Runtime state does not survive
host disposal, although DSH and Codex can retain their normal session logs.

## Codex Leader

The [Codex plugin](../packages/codex/plugin) starts a local stdio MCP server.
Its Skill tells the current thread to discover and activate a Team. The MCP
server starts in the installed plugin directory, so discovery and activation
take the absolute project directory. Teamwork binds each activation to the
Codex-supplied `_meta.threadId` and rejects missing identity on stateful calls.
A thread cannot select another thread's activation through tool arguments.

The [Leader server](../packages/codex/src/server.ts) shares TeamRun and the
[ACP session manager](../packages/acp/src/index.ts) with DSH. Each member gets
a separate role-bound MCP connection. The Leader endpoint advertises a fixed
Board tool catalog and checks grants on every operation. Member commands come
from the host (`codex-acp` on PATH or the `TEAMWORK_CODEX_ACP` executable in the
server environment). Team files supply instructions only. Additional ACP
permission requests are denied. Board grants cover Teamwork tools only.

### Waiting for members

`team_delegate` returns after enqueueing. Members publish to the Board and
resume one another even while the Leader waits. `team_wait` returns on a
question, notification, failure, idle state or timeout (up to 45 seconds).
It drains queued notices and includes current status. If still busy the
Leader waits again. After a cancelled wait, use `team_status` to inspect work
and answer outstanding questions by ID. A wait occupies a tool call in the
current turn. Once that turn ends, Codex needs new input to run the Leader
again. There is no background daemon. Exiting the Team or losing the server
ends the activation. Reopening a conversation cannot recover in-memory state
from a previous process.

## Tests

`pnpm test` covers loader failures, role permissions, subscription delivery,
batching, cancellation, the dispatch limit and question routing. The DSH
integration mounts the production Agent Loop with JSONL persistence and
scripted responses. The external-member test launches a deterministic ACP
peer with a real MCP client and checks that a developer cannot publish a
review. `pnpm smoke` installs the bundle in a temporary headless profile
and runs the example against a scripted model. Neither exercises a live
account or evaluates the quality of a model's code.
