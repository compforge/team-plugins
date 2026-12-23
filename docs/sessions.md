# Binding a Playbook to a harness

A user who delegates a goal in Codex keeps talking to the agent in that
thread. That agent is the Leader. The user can answer a question or clarify
the scope there without opening a member session. The Leader owns the members it
delegates to, even when one member wakes another through the Board.
The same Main Agent can lead several teams concurrently. It joins each
Board as `main` on the first write. A team's goals, messages, subscriptions
and capacity stay local. Each member's backend manages its own session.
Only Main holds the implicit `leader` role. If no role matches or delegation is
unavailable, Main handles the work within its permissions and explains the constraint. Preserve approval
and [independent checks](architecture.md#from-an-inbox-to-a-turn).
The host binds `main` to the existing conversation. It consumes no `maxMembers` slot.

Hosting that conversation and running a member are separate responsibilities.
For example, selecting Codex for a DSH developer leaves the user talking to
the DSH Leader.

| Leader conversation | Where BoardBinding lives | Where members run |
| --- | --- | --- |
| Codex thread | Local stdio MCP server started by the plugin | Native Codex subagents by default, optional ACP |
| DeepSeek Harness (DSH) root | In-process Cordis plugin | Native DSH children by default, Codex via ACP for selected roles |

## Codex App Server

In a Codex conversation, setting a role's harness to `codex` selects the
[App Server Client](../plugins/codex/src/client.ts). The host needs a signed-in
`codex` on PATH with support for dynamic tools. Each active member gets a
private stdio process and its own thread. The member process disables the
Teamwork Leader plugin. The four Board tools bind to the member and check
the active thread and turn on every call.

The CLI uses its local configuration and login. Only read-only and workspace-write
sandboxes are supported. The member cannot approve interactive requests.
Use a trusted workspace and check the CLI's permissions before delegating.
A role model overrides the CLI default. A missing saved thread starts a fresh
one. Other resume errors surface to the Leader. An interrupted connection after
submission blocks the member pending inspection of prior effects.

## Reopening a Board

The Leader is the main member. Its session and each teammate's own session
advance the same work. Within one Main Session, keep using the same session
for a given member whenever its harness allows. Only the live connection
and its permissions belong to an activation.

A Main Session identifies a conversation within its harness. An activation
ID identifies one run of a Playbook in that conversation. Codex uses
the Leader's `_meta.threadId` and DSH uses the root Agent's session ID.
Together with the Playbook name, these select the [Board](architecture.md#board-contract).
Changing the working directory can change the [effective files](architecture.md#playbook-layers).
Codex and DSH keep the working directory fixed while the session binding is live. Only use trusted
definitions that can share the existing goals and messages.

Exiting or restarting the plugin ends the live activation. Reopening the
Playbook restores open goals, posts and joined members allowed by the
current definition. An assignment that never joined frees its slot on
reopen. Check `read_goals` for outstanding work. Each new
goal needs a free slot. Review past posts before continuing because the
new activation starts with empty queues and no pending wakeups.
Restoring posts never wakes subscribers. The Board persists even with
[Observation](observation.md) disabled.

Member identity has the form `Playbook/role/name`. For example, the
same `patch-review/developer/api` can appear on two independent Boards.
The Leader can use the full identity. Teammates use `developer@api`. The original
conversation keeps the identity `patch-review/leader/main`. Each activation starts with the Leader's own permissions and
fresh host bindings. Invitations, private context and child handles
from an earlier activation grant no access.

On resume, `playbook_list` returns saved Board names in `boards` for this
Main Session. Inspect goals and members before posting new work. The Board stores the latest
session ID for each member identity alongside its roster, even without
observation. Only the host sees these references. For example, two developers
share role settings but `developer@api` and `developer@ui` resume independently.

Only new work triggers a resume attempt. The member harness, backend, model
selection and workspace must match. A missing or incompatible reference
allows a new session. A replacement keeps the member identity and supersedes
the old ID. Verify prior effects before continuing interrupted work.
Host eviction or loss of a connection ends the live binding. The saved
session ID remains a candidate until a new session takes its place.

## Codex conversation and subagents

The [Skill](../plugins/codex/plugin/skills/teamwork/SKILL.md) guides the
current agent through discovery, routing and [waiting](architecture.md#codex-leader).
The [MCP server](../plugins/codex/src/server.ts) uses Codex's `_meta.threadId`
to identify the Main Session. The project path selects the catalog. A
qualified receiver or `playbook` selects one Board. A single `codex_wait`
collects native actions and notices across the Leader's teams. Two threads in one checkout can use the same Playbook
independently, even if they use the same plugin process.

### Joining the shared Board

Codex can start a separate stdio plugin process for every child. The
[native adapter](../plugins/codex/src/native.ts) creates a private local
socket for each activation so every member reaches the same BoardBinding. The
Leader and members share message tools. Only the Leader writes goals. A subscription changes
who receives work, while the child remains under its original Codex parent.

When an invitation includes `resumeThread`, the Leader targets that thread
with `followup_task` and the new invitation. It spawns a fresh child if no ID
is available or Codex cannot resume it before delivery. In either case the
child joins with a new single-use invitation. Invitations are bearer credentials
for a member. Keep them out of Board posts and other children's prompts.
`codex_inbox({invitation})` binds the child's thread and connection to that member and returns
its role instructions. Subsequent Board calls derive identity from the binding.
This assumes trusted local processes sharing the same temporary directory.

### Keeping members available

Opening a Board registers subscriptions without starting children. Assignments,
answers and Board notifications queue work by member. Native bindings list members with pending
work and members whose connections have failed. When a post reaches a new or idle role,
`codex_wait` wakes the Leader even if the post arrived before the wait.
Only Codex can start or resume the child. The Leader keeps its handle and
acts once per invitation. The queued work stays in the member's inbox.

A child calls `codex_inbox` without arguments for a batch, then reports its ID and exactly
one of `result` or `failure` in the next call. The report describes execution.
A reviewer who finds a defect posts the findings to the responsible member
on the Board and reports `result` for the completed review. The Playbook
can still block delivery until the defect is fixed. A child waiting for an answer also uses
`result`. Use `failure` only when an execution error prevents completion,
such as when the reviewer cannot open the patch. This alerts the Leader.

One Codex turn can handle multiple batches. New messages received during
work stay queued for the next batch.
A repeated report cannot settle another batch. Reporting returns the next
queued batch, or `idle` as soon as this member's queue drains. On idle the
child ends its Codex turn even if other members are working.

Later work for that child appears in `native` with `state: "idle"`. The
Leader resumes the existing child and tells it to call `codex_inbox`.
For example, if a reviewer requests changes after the developer parks,
the Board queues the message and a Leader wait returns the developer's binding.
The child connection grants access only to its own Board. A saved thread cannot claim an invitation from another team in the same Main Session.

Codex can reclaim an idle child. When the socket closes, Teamwork retires
the binding. The member keeps its Board identity, history, subscriptions and
`maxMembers` slot. Later work gets a fresh invitation.

### Recovering one member

A native Codex member has 90 seconds after dispatch to receive the batch
through `codex_inbox`. Joining alone leaves that deadline in place. After
receipt, 30 minutes without explicit progress stalls the member. During long
work, use `post_message` with `kind: "progress"` and a short update. Repeated polls, Board
reads and heartbeat reminders leave the deadline unchanged.

Each backend chooses inside `Client.run` whether it can resume the previous
agent or session for a member. When resume is unavailable before delivery,
start a fresh one with the same member identity. Only Codex can start a
native child, so its backend supplies the Leader with a single-use invitation
and an eligible `resumeThread` when available.

- A missed pickup or a disconnect before receipt invalidates the invitation
  and closes any bound socket. The batch fails once. Pending work can proceed
  with a new invitation, including on the same thread.
- An explicit `failure` report settles that batch and leaves the child
  available. The backend can also continue after a confirmed stop.
- A disconnect after pickup or a stall leaves the execution uncertain.
  Teamwork blocks that member for this activation and alerts the Leader.
  Inspect `members[].fault` in `read_members`, stop the old child and verify
  files, messages and external effects before assigning overlapping work.
  Other members can continue. If needed, reopen the Board after confirming
  the old execution has stopped and explicitly delegate only remaining work.

## The host contract

[BoardBinding](../core/src/runtime/index.ts) sees a logical member and an inbox.
The host looks up the model, harness and tools by role. It routes work by
activation and member address. Use `receivers: ["developer@api"]` to assign
work and reuse the same address for follow-ups. A reply defaults to the original
sender. See [member routing](architecture.md#from-an-inbox-to-a-turn)
for the first assignment and subscription rules.

Reuse a session when available. When a new session is needed, keep the
member's address, original join time and Board access.
For a new binding, call `run.newSessionPrompt` before `received`. If the
member previously picked up work, the prompt points to the current goals
and links the member's latest progress report and latest collaboration post,
when available. This works even when two members share a role. The links
let the member read original evidence without copying message bodies or
private session history into the prompt. The new session must still check
side effects and ask for any missing context. A failed assignment is never
replayed. First assignments and turns that reuse a session get no extra
instructions. Only a live activation has pending work.

All participants can check role capacity and member activity in `read_members`
and open goals in `read_goals`. The Leader
can add or complete goals with `write_goal`. Call `bound` on successful
binding and `received` when the member receives the batch. A new binding
alone leaves the last wake time unchanged.

### Progress and heartbeat reminders

Send `kind: "progress"` using the bound message tool. Use `read_messages`
with `kind` and optionally `sender` or `role`. See [message cursors](architecture.md#reading-messages)
and [heartbeat](architecture.md#heartbeat) for the timing of active
reminders. A Board read has no effect on message delivery.

The main member receives a review reminder through its Controller while work
is running or queued for execution. Open goals alone stay quiet.
In Codex, `codex_wait` returns the latest pending reminder. DSH delivers the
notice to the original Leader. Review goals, the roster and progress on the
Board. Waiting alone leaves the review due.

[Loop Guard](architecture.md#loop-guard) can stop a repeating wakeup.
Inspect the cited post and assign fresh work if still needed.

### Turn completion

The [Controller](architecture.md#dispatch) can offer an eligible direct
message to `Client.steer`. Return `true` for acceptance or `false` when no
delivery occurred. Throw if delivery is uncertain. A completed offer describes
backend admission only. The model may still fail before acting.

- Native DSH attaches the message to the current child's next accepted
  pre-step. If the run ends first, the offer is declined and the message stays
  queued. This avoids waking an idle child outside the Controller.
- ACP under either host uses `acpx.steerTurn` against the current session.
  `ACP_STEERING_UNSUPPORTED` allows a follow-up. With `ACP_TURN_NOT_ACTIVE`,
  the request may already have reached the agent. Treat this error and a
  response timeout as uncertain delivery. Check prior effects before
  assigning the work again.
  Starting another turn with mode `steer` would queue a separate prompt.
- Native Codex MCP cannot safely push into a running child. The child picks up
  pending messages in the next batch via `codex_inbox`. The Leader never needs
  to forward their contents.

Register client factories on the Main Session's `ClientRegistry` by qualified role identity. Each factory
receives a `Member` and returns a Client dedicated to that member.
Reuse it across turns. Clear turn-specific handles when each turn settles.
On shutdown, `Teamwork.close()` closes all live Board bindings and waits for each Client to release
resources, including any connection still being established.
The member's Controller passes the batch ID, input and abort signal to `run`
as a single `RunInput` object. The returned promise
settles when the backend finishes the member turn. Returning
when a message is accepted would let the scheduler report idle or send the
next batch while the first turn is still running. Tell the Leader when
continuation fails or private context is unavailable. Never replay a batch
that may already have started.
Supply one `MainClient` per Main Session. It serializes delivery from all
Leader Controllers to the host's [inbox](architecture.md#when-the-leader-acts).
A delivered result confirms host admission only. The host owns the user's turn
and its lifetime. Closing a Board cancels only that Board's pending deliveries.

## Native DSH children

The [Cordis plugin](../plugins/dsh/src/index.ts) derives the project from
the root session and installs role-specific guidance and tools. The shared
host configuration selects external members by Playbook and role. Native members
need a local DSH Agent. Only the local provider (marked `continuable` by DSH)
accepts a reserved child ID so the [session adapter](../plugins/dsh/src/sessions.ts)
can bind Playbook tools before DSH assembles the first tool set. A one-shot
external `spawn` provider has no such binding mechanism.

With session persistence and query services available, follow-ups address
the same child and wait for `subagent/end`. If DSH rejects delivery before
admission because that child cannot resume, the adapter revokes its binding,
alerts the Leader and delivers the pending input to a fresh child. Other
errors fail the batch. Without either service, activation warns the Leader
and the adapter starts a fresh local child for each batch, revoking access
when the batch ends.

A restored child can also send a settlement message directly to its parent.
The adapter filters these duplicates only for its own children. If a filtered
message starts an empty parent turn, the adapter waits for that turn to end
before steering the Leader. Otherwise the notice can remain parked.

## Board messages

Set `spec: "0.4"` in `PLAYBOOK.md`. Use an optional `watch` list in the
Leader or role header. Describe what to share in the role instructions.
Codex, DSH and ACP use the same [Board operations](architecture.md#board-contract).

```js
post_message({ receivers: ["developer@api"], task: "export", content: "Check the date filter" })
read_messages({ ids: [messageId] })
post_message({ topic: "changes.ready", task: "export", content: "Patch A passes the date tests" })
post_message({ replyTo: messageId, content: "Ready for review" })
```

Any member can use `receivers: ["developer"]` to reach the task owner or
start the first developer within capacity. Only Main can add a named developer.
Direct receivers get the full message even without a watch. Members can read
any message on the Board, including messages addressed to someone else.

## Role harnesses

Choose a harness and model in `roles/<id>/config.json`. For example, a
developer can request `{"harness":"codex","model":"fast-model"}`. Replace
the example model with one the selected harness supports.

At activation, both hosts [resolve each field](../plugins/acp/src/harnesses.ts)
from the role override in `~/.teamwork/config.json`, then the role file, then
Main's harness and model. An explicit switch to another harness uses that
harness's default model unless the role selects a model. All members of a
role share its settings. Only `harness` and `model` can be overridden. A zero
`maxMembers` on the role or Playbook disables delegation in that scope.
The host still validates the syntax but skips the availability check.

```json
{
  "harnesses": {"codex": ["/opt/agents/bin/codex-acp"]},
  "roles": {
    "shipyard/architect": {"harness": "codex"},
    "shipyard/developer": {"harness": "codex"}
  }
}
```

- Omit the harness or select `native` to use the host's own subagents by default.
- A matching host name selects the host backend (Codex App Server or DSH subagents) even when
  the command table contains that name. In this example, only DSH needs
  the Codex command. Main stays in its original conversation.
- For any other name, `harnesses` must supply an ACP executable and optional
  arguments. Use a distinct name such as `codex-preview` to pin an adapter
  on both hosts. Any trusted Playbook can request a configured command.
  Role files cannot supply commands or credentials.

When upgrading, rename `profile` to `harness` in each role file and host
override, and `profiles` to `harnesses` in the host configuration.
Old keys fail validation.

An unavailable harness blocks activation. An adapter startup or model selection
failure is reported to the Leader when that role first runs. ACP selects the
model before prompting. Native DSH sets child agent options. Native Codex
returns the model with the invitation for the Leader's spawn call. The MCP
plugin cannot independently verify the model Codex actually used. Configuration
changes take effect on the next activation.

## External members over ACP

Both hosts use the [ACP session manager](../plugins/acp/src/index.ts).
The host chooses the trusted adapter command. Each member's first batch
tries the stored ACP protocol session ID through `resumeSessionId` or creates
a session in the project directory. Each activation supplies fresh MCP tools and
role instructions. Subsequent batches reuse that handle and require the
same directory. A failed reconnect is reported to the Leader. Under
DSH, the [external provider](../plugins/dsh/src/acp.ts) registers each
turn with DSH so the parent can wait for it. The ACP client lasts through the activation.
The member session can survive a client restart.

ACP carries turns to the external agent. A separate [MCP relay](../plugins/acp/src/mcp.ts)
binds a private Unix socket to one member. The member can send
and read messages, read members and read goals. Only Main can write
goals.

If resume fails during setup, the adapter can open a new session before
submitting the first prompt. Some adapters initialize MCP during the first turn. If a turn
finishes without that handshake, Teamwork reports failure even if the member
produced output. After an invocation failure, Teamwork retires the client
and closes its tool relay. The next batch first tries to resume the member's
session with a new client. Check the workspace before reassigning work because the adapter
may already have edited files.

The adapter runs locally with the invoking account's environment and its own
sandbox. DSH shell restrictions do not transfer to it. Teamwork denies ACP
permission requests. Board access controls neither file access nor shell
execution. Use trusted Playbooks, workspaces and commands.

## Verification

- [Codex server tests](../plugins/codex/test/server.test.mjs) check thread
  isolation, invitations, questions, review rounds and disconnects across
  separate instances of the bundled MCP server. They also check that the
  Board survives a process restart without an Observation journal.
- [DSH plugin tests](../plugins/dsh/test/plugin.test.mjs) exercise native
  continuation, answers, external sessions, setup failures and Board
  isolation across root sessions with a scripted Agent Loop.

The tests drive MCP clients and scripted ACP peers. For changes to the
Codex lifecycle, also exercise spawn and resume in the CLI. Verify a
developer can ask a question, handle a revision request from a reviewer
and receive follow-up work after the Playbook goes idle.
