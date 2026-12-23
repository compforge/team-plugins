# Binding a Playbook to a harness

A user who delegates a goal in Codex keeps talking to the agent in that
thread. That agent is the Leader. The user can answer a question or clarify
the scope there without opening a member session. The Leader owns the members it
delegates to, even when one member wakes another through the Board.
The original conversation joins immediately as member `main`.
Only Main holds the implicit `leader` role. When delegation is unavailable,
`playbook_cover` requires a brief, non-sensitive `reason` for a temporary role.
Return to `leader` without a reason. See [delegation and coverage](architecture.md#from-an-inbox-to-a-turn).
The host never dispatches `main` or counts it against `maxMembers`.

Hosting that conversation and running a member are separate responsibilities.
For example, selecting Codex for a DSH developer leaves the user talking to
the DSH Leader.

| Leader conversation | Where PlaybookRun lives | Where members run |
| --- | --- | --- |
| Codex thread | Local stdio MCP server started by the plugin | Native Codex subagents by default, optional ACP |
| DeepSeek Harness (DSH) root | In-process Cordis plugin | Native DSH children by default, Codex via ACP for selected roles |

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
The same name in that session still opens the same Board. Only activate trusted
definitions that can share the existing goals and messages.

Exiting or restarting the plugin ends the live activation. Reopening the
Playbook restores open goals, posts and joined members allowed by the
current definition. Check `board_goals` for outstanding work. Each new
goal needs a free slot. Review past posts before continuing because the
new activation starts with empty queues and no pending questions.
Restoring posts never wakes subscribers. The Board persists even with
[Observation](observation.md) disabled.

Member identity has the form `Playbook/role/name`. For example, the
same `patch-review/developer/api` can appear on two independent Boards.
Use its local address `developer@api` when delegating. The original
conversation keeps the identity `patch-review/leader/main` while covering
a role. Each activation starts with the Leader's own permissions and
fresh host bindings. Invitations, private context and child handles
from an earlier activation grant no access.

On resume, `playbook_list` returns saved Board names in `boards` for this
Main Session. Activate the relevant Playbook. The Board stores the latest
session ID for each member identity alongside its roster, even without
observation. Only the host sees these references. For example, two developers
share role settings but `developer@api` and `developer@ui` resume independently.

Only new work triggers a resume attempt. The member harness, backend, model
selection and workspace must match. A missing or incompatible reference
allows a new session. A replacement keeps the member identity and supersedes
the old ID. Verify prior effects before continuing interrupted work.
Releasing a slot or losing a connection ends the live binding. The saved
session ID remains a candidate until a new session takes its place.

## Codex conversation and subagents

The [Skill](../plugins/codex/plugin/skills/teamwork/SKILL.md) guides the
current agent through discovery, activation and [waiting](architecture.md#codex-leader).
The [MCP server](../plugins/codex/src/server.ts) binds each activation to
Codex's `_meta.threadId`. The project path selects the catalog. The thread
selects the live Playbook. Two threads in one checkout can use the same Playbook
independently, even if they use the same plugin process.

### Joining the shared Board

Codex can start a separate stdio plugin process for every child. The
[native adapter](../plugins/codex/src/native.ts) creates a private local
socket for each activation so every member reaches the same PlaybookRun. The
Leader and members share reads and have separate write tools. A subscription changes
who receives work, while the child remains under its original Codex parent.

When an invitation includes `resumeThread`, the Leader targets that thread
with `followup_task` and the new invitation. It spawns a fresh child if no ID
is available or Codex cannot resume it before delivery. In either case the
child joins with a new single-use invitation. Invitations are bearer credentials
for a member. Keep them out of Board posts and other children's prompts.
`playbook_join` binds the child's thread and connection to that member and returns
its role instructions. Subsequent Board calls derive identity from the binding.
This assumes trusted local processes sharing the same temporary directory.

### Keeping members available

Activation registers subscriptions without starting children. Assignments,
answers and Board notifications queue work by member. Native bindings list members with pending
work and members whose connections have failed. When a post reaches a new or idle role,
`playbook_wait` wakes the Leader even if the post arrived before the wait.
Only Codex can start or resume the child. The Leader keeps its handle and
acts once per invitation. The queued work stays in the member's inbox.

A child calls `playbook_next` for a batch, then reports its ID and result or
failure in the next call. One Codex turn can handle multiple batches.
A busy member can receive updates for the same batch on its next tool call.
A repeated report cannot settle another batch. Reporting returns the next
queued batch, or `idle` as soon as this member's queue drains. On idle the
child ends its Codex turn even if other members are working.

Later work for that child appears in `native` with `state: "idle"`. The
Leader resumes the existing child and tells it to call `playbook_next`.
For example, if a reviewer requests changes after the developer parks,
the Board queues the hint and a Leader wait returns the developer's binding.
Exiting a Playbook revokes access. The Leader closes its children in Codex.

### Releasing an idle child

Keep idle children for reuse when possible. If Codex needs a slot, choose a
child from `playbook_status.releasable` whose private context can be dropped.
The Leader calls `playbook_release({member, thread})` with that exact pair.
Teamwork checks the binding again and rejects release if the child has a
fault, active or queued work, or an unanswered question. On rejection leave
the child open and check status again. Only after success close that handle
in Codex. Teamwork revokes the old thread's authority before it disconnects.

The member keeps its Board identity, history, subscriptions and `maxMembers`
slot. Its next assignment or subscription creates a fresh invitation.
Use the invitation's `resumeThread` if Codex can restore it. A replacement
child receives links to prior evidence and only the new work.

### Recovering one member

A native Codex member has 90 seconds after dispatch to receive the batch
through `playbook_next`. Joining alone leaves that deadline in place. After
receipt, 30 minutes without explicit progress stalls the member. During long
work, call `playbook_progress({batch, text})` with the current batch ID. A valid
call renews the deadline even if you omit the text. Repeated polls, Board
reads and heartbeat reminders leave the deadline unchanged.

When Codex closes an idle child, Teamwork releases its binding silently.
The next assignment, answer or subscription can resume the saved session.
A missed pickup, stall or disconnect with a dispatched batch revokes the binding
and alerts the Leader. An active batch fails once. Later inputs remain
queued for that member while others continue. A reported task failure
alone leaves the connection usable.

1. Inspect `members[].fault` and the affected address in `playbook_status`.
   Stop the old Codex child if one started. Check files, Board posts and
   external side effects. The plugin cannot stop other tools or verify these
   checks. If uncertain, keep the member blocked.
2. The Leader calls `playbook_recover` with the full member address in `member`,
   the current fault's `id` in `faultId`, and both `childStopped` and
   `effectsChecked` set to true. Only this member's queue resumes. A fresh
   invitation appears when work is pending.
3. Follow the invitation's `resumeThread` if available. A fresh child loses
   the old private context. The Board and open questions survive. Supply any missing context and
   delegate only the remaining work. Failed batches are never replayed.

## The host contract

[PlaybookRun](../core/src/runtime/index.ts) sees a logical member and an inbox.
The host looks up the model, harness and tools by role. It routes work by
activation and member address. For example, use `role: "developer"` and
`name: "api"` to delegate to `developer@api`. Reuse both fields on follow-ups.
Answers return to the member that asked. See [member routing](architecture.md#from-an-inbox-to-a-turn)
for the first assignment and subscription rules.

Reuse a session when available. When a new session is needed, keep the
member's address, original join time, open questions and Board access.
For a new binding, call `run.newSessionPrompt` before `received`. If the
member previously picked up work, the prompt points to the current goals
and links the member's latest progress report and latest collaboration post,
when available. This works even when two members share a role. The links
let the member read original evidence without copying message bodies or
private session history into the prompt. The new session must still check
side effects and ask for any missing context. A failed assignment is never
replayed. First assignments and turns that reuse a session get no extra
instructions. Recovery of a fault or an open question is scoped to the live activation.

All participants can check `board_members` for joined members and
`board_goals` for current priorities. Use `board_history` to trace
operations across activations, including goals that were completed.
Pass the returned `next` as `after` to read another page. Call `bound` on a successful binding
and `received` when the member receives the batch. A new binding alone
leaves the last wake time unchanged. The Leader uses `board_add_goal`
and `board_complete_goal` to keep several goals in progress. Only publishing a
collaboration message can wake subscribers.

### Progress and heartbeat reminders

Every dispatched member receives its batch ID in the prompt or in the
`playbook_next` response. Pass it to `playbook_progress` with a short `text` update.
The main member reports with text alone. A text update creates a timestamped
Board post of kind `progress`. Use `board_list` or `board_search` with
`kind: "progress"` and optionally `sender` or `role`. Follow the
[message cursors](architecture.md#reading-messages) to find older reports
and use `board_read` for the full update. Omit text on a dispatched batch
to signal liveness without creating a post.

PlaybookRun checks every 30 seconds for a review or update overdue by ten
minutes. A working member receives a reminder on its next Teamwork MCP
response or native DSH model step. The host consumes the reminder through
`takeReminder` while that batch is active. A reminder never creates a batch,
starts a child or completes an assignment. A member waiting on a question
can resume reporting once work continues.

The main member receives a review reminder through `Host.notify` while work,
questions or held subscriptions remain. Open goals alone stay quiet.
In Codex, `playbook_wait` returns the latest pending reminder. A waiting call
can wake on a reminder. DSH delivers the notice to the original Leader.
Review open goals, the roster and progress on the Board, including while
covering a role. Waiting alone leaves the review due.

### Resolving a held subscription

When a subscription chain repeats or gets too deep, inspect `playbook_status.loops`
and read the post identified by `postId`. Other chains continue independently.
Only the Leader can call `playbook_resolve_loop` with the loop `id` and an `action` of
`resume` or `stop`. Resuming releases that handoff once. In Codex, check
the returned native bindings for any child that now needs a turn. Stopping
discards the held delivery and preserves the Board post.

### Turn completion

The core keeps [in-flight updates](architecture.md#dispatch) queued until
the adapter calls `run.takeUpdates(memberId)` for a member that has picked
up its batch. Native DSH children get this context in an accepted pre-step.
Codex and ACP members receive an optional `updates` object with `batch` and
`messages` on a successful Teamwork MCP tool response. No additional poll
is needed. MCP cannot interrupt a running model or tool. A member with no
further interaction receives the queued input as follow-up work.

The handoff records delivery to the adapter. It cannot establish that the
model read the message. After a disconnect, check the Board and any side
effects before retrying.

`Host.run` covers one batch through the end of the member turn. Returning
when a message is accepted would let the scheduler report idle or send the
next batch while the first turn is still running. Tell the Leader when
continuation fails or private context is unavailable. Never replay a batch
that may already have started.
`Host.notify` delivers a notice to the originating Leader using the host's
[turn model](architecture.md#when-the-leader-acts).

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

## Upgrading to draft 0.3

Upgrade the plugin, CLI and Playbook together. Move each definition from
`.agents/teams/<name>/TEAM.md` to `.agents/playbooks/<name>/PLAYBOOK.md`,
keeping all sibling files and directories. For a symlinked installation,
point the new link at the updated Playbook directory. Only the new path is
discovered. Project and home directories follow the same layout.

For definitions older than draft 0.3, in `PLAYBOOK.md`, change `spec` to `"0.3"`
and rename the `members` field to `roles`. Move each `members/<id>/MEMBER.md`
to `roles/<id>/ROLE.md` with its sibling tools and configuration. Update
relative links. In `~/.teamwork/config.json`, rename the top-level `members`
map to `roles`. Keep the same keys, e.g. `shipyard/steward`, for unchanged Playbook and role names. Start a new activation after upgrading.
Direct tool callers must supply `role`, `name` and `task` to `playbook_delegate`.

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
- A matching host name (`codex` or `dsh`) selects native subagents even when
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
lets that agent call `playbook_ask` and its permitted Board tools over a private
Unix socket. The host binds the connection to one member. DSH and dedicated ACP connections expose named
writers directly. Native Codex shares one static MCP catalog across threads.
Its role instructions list the available tools and input schemas. The
`playbook_call` bridge accepts a tool name and input. The binding identifies the author.
The role determines the allowed writers and their topics.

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
