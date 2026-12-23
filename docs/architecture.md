# How a Playbook guides work toward a goal

In [patch-review](../examples/patch-review/PLAYBOOK.md), a user asks for a fix
and evidence that the fix works. The Leader gives the developer one assignment.
The Playbook defines the review criteria and each role's subscriptions.
Teamwork delivers each revision to the
reviewer and routes requests for changes back to the same developer.

```text
User       -> Leader       Request a fix and verification
Leader     -> Developer    Assign the fix
Developer  -> Board        changes.ready (revision A) wakes Reviewer
Reviewer   -> Board        reviews.changes_requested (A) wakes Developer
Developer  -> Board        changes.ready (revision B) wakes Reviewer
Reviewer   -> Board        reviews.approved (B)
Leader     -> User         Report the result after checking B and its tests
```

The reviewer can start before the developer finishes its turn. Both work
from the revision named in the post. The Leader checks that the approval
and tests refer to the latest revision. Another Playbook can use the same runtime
with different roles, topics and completion criteria.

## From a Playbook to a live run

Ordinary requests stay with the current agent. The agent can match the
request against Playbook descriptions even when it can do the work alone.
[Discovery](../core/src/loader/index.ts) lists one entry per name using the
effective `PLAYBOOK.md`. Listing creates neither a BoardBinding nor a Board.
The Main Agent leads all teams in one [Teamwork](../core/src/runtime/teamwork.ts)
session. BoardManager indexes Boards by Playbook name. MemberManager indexes
roles by `playbook/role` and Controllers by `playbook/role/name`. ClientRegistry
selects backends by qualified role. These three indexes are peers.
The first write binds the validated Playbook to its [Board](../core/src/runtime/index.ts).
Each roster handles local aliases, watches, queues and capacity independently. Two conversations
using the same Playbook in the same checkout have independent Boards. A post in
one conversation cannot wake a subscriber in the other.

The original request stays with the Leader. The Leader chooses a goal safe to
share. Each member receives [role guidance](../core/src/runtime/guidance.ts),
the goal and its own incoming work. Its harness resolves referenced skills.
A [session binding](sessions.md) lets the host preserve private working
context when possible. The member's address survives a session replacement.

Use `playbook_list` to discover definitions and the five Board tools below
to coordinate work. Native Codex requires [two private bridges](sessions.md#codex-conversation-and-subagents)
for child delivery and Leader waits. Status and observation identify the
definition by `playbook` and the journal distinguishes runs by `activationId`.

## Playbook layers

A name selects an ordered set of `.agents/playbooks/<name>` directories.
Teamwork checks the working directory and its parents through the nearest
Git root, including that root. A `.git` directory or file marks the boundary,
so nested repositories and worktrees stop the search. Outside Git, only
the working directory counts as a project layer. The user layer
`~/.agents/playbooks/<name>` comes last.

The [loader](../core/src/loader/files.ts) checks each relative path in
priority order. The first file supplies the entire value. A project can
omit `PLAYBOOK.md`, replace just a role or clear one authority level with
an empty file. A JSON override replaces every field. No `extends` declaration is needed.

Resolve a relative reference from the referring file's logical location,
then look up the target across all layers. A role from home can use a
project checklist, and a project role can refer to a checklist from home.
Validation checks the selected files and their relationships. A malformed
override fails validation even if a lower layer has a valid copy.

Only use trusted layers. A linked Playbook directory is allowed, but links
inside it must stay within that layer. Project overrides can change authority
rules and role instructions. Harness permissions still apply.

## Board contract

[Board storage](../core/src/board/store.ts) keeps a private SQLite file at
`~/.teamwork/sessions/<harness>/<session>/<playbook>/board.sqlite`. One host
at a time writes to a Board. The Inspector reads committed snapshots. A dead
host's process ID no longer holds the writer slot. Only use trusted definitions.
Changing the layers for a name in the same Main Session reopens its Board.

Members work independently toward one shared outcome. The Board holds
the context they choose to share. Each member decides what to do after
reading the latest evidence. A member can go idle while others keep working.
The Leader checks the combined result against the goals.

```mermaid
flowchart LR
  subgraph Member
    I([Idle]) -->|Direct / Watch| R([Running])
    R --> W[Check context and work]
    W -->|Work complete| I
  end
  B[(Shared Board)] -->|Read| W
  W -->|Write| B
  B <--> M[Member]
  B <--> N[Member]
```

SQLite retains an operation log for inspection. The Board stores shared
content in full even when observation is disabled. Keep private information
out of messages, including direct requests and questions.

The current conversation joins first as `main` and remains the only Leader.
It consumes no member slots. A member's global identity combines the Playbook,
role and member names. For example, `patch-review/developer/api` uses the
address `developer@api`. Main keeps `patch-review/leader/main`. Each Board
tracks membership, limits and operations independently.
Main can inspect roles before opening any Board. For Main, `read_members`
and `read_goals` span teams unless scoped by `playbook`. Use `identity` from
the directory as a receiver, e.g. `patch-review/developer` for automatic
assignment or `patch-review/developer/api` for a specific member. Use
`playbook` for unqualified calls, including topic posts and message reads.
A single existing Board is implicit. Mixed Board destinations fail before
delivery. Other members use local addresses on their own Board.

Every member can read three zones.

- `read_members` returns `roles` and `members` in one snapshot. Each role
  lists its `id`, `description`, `watch` topics, `assigned` count and optional
  `maxMembers`. The implicit Leader uses the Playbook description and watches.
  Use the description to find the right role, then address an existing
  member by ID, send to the role ID or post a matching topic. For example, a developer can
  publish `changes.ready` when the reviewer watches that topic, even with
  `assigned: 0`. A zero limit disables delegation. An omitted limit
  leaves capacity subject to the Board's top-level `maxMembers`, which
  excludes the Leader. Each assigned member has one entry in `members`,
  including during first dispatch. Only Main gets results, failure details,
  fault details.
- `read_goals` lists open goals in creation order. Only Main uses
  `write_goal({playbook,action:"add",text})` or `write_goal({playbook,action:"complete",text,createdAt})`.
  Each goal belongs to its original Board. Copy all three fields from the returned goal to complete it.
  Goal changes do not wake members.
- `read_messages` and `post_message` share evidence and coordinate work.
  Codex, DSH and ACP members use the same names and arguments.
  A Codex Leader supplies the absolute project `cwd` on first use, either
  to `playbook_list` or directly to a Board tool. DSH uses its root workspace.

### Reading messages

Use `read_messages({task:"csv",receiver:"developer@api"})` for previews.
Filters include explicit receiver, sender, role at publication, task, topic,
kind and substring query. A watcher need not appear in receivers.
Reuse filters with `before` or `after` for chronological pages (default 20,
maximum 50). Read full messages with `read_messages({ids:[...]})`.
Reads leave every member's pending work intact.

### Publishing messages

Only `content` is required. The binding supplies sender and role. The Board
records the ID and time. Optional `task` keeps related work together. A
`replyTo` defaults to the original sender and task. A single active task
can supply the task label. When batching separate tasks, set it explicitly.
The [message types](../core/src/board/message.ts) share one format.
`kind` defaults to `message`. Use `question` for a request for information
and `answer` with a required `replyTo` for a response. A `progress` update
without a topic, receivers or reply stays quiet. All kinds follow the same
delivery rules.
Message topics carry no authority. Verify sender, scope and evidence.

### Who wakes on a post

The [MemberManager](../core/src/runtime/manager.ts) checks recipients before
publication. Once the Board stores the message, each recipient gets the
complete message as a JSON line. This includes the sender, role, receivers,
timestamp, ID, kind, content and any task, topic or reply target. Members and
the Leader can act on this directly. Use `read_messages` for missing context
or a clipped tool result. Reading a post never acknowledges delivery.

1. Anyone can send to a role ID without a watch. Teamwork selects the task
   owner or the first member and starts the first member when the role is empty.
   The Board saves the resolved addresses in `receivers`. An implicit reply
   goes to the original sender. Anyone can address `main` or an existing
   named member. Only Main can create a new `role@name`.
2. `watch` on a role or the Leader matches the exact message topic.
   A receiver in that role satisfies its watch. Deduplicate by member and
   exclude the sender. A capacity problem goes to Main.
3. A direct receiver who also matches a watch gets one direct delivery.

Codex checks each call against the active seat. DSH and ACP expose the
tools available to the bound member. Only Main can change goals.

## From an inbox to a turn

A role declares instructions, optional watches and execution settings.
A member keeps its address across activations and has one serial inbox per activation.
Main alone holds the implicit Leader role. When a role matches and delegation is
available, the Leader coordinates and delegates even simple edits. Reuse a suitable member by name and queue work when
busy. Start another member for independent work within capacity. For example, two reports can use separate
researchers. A follow-up on the first report goes back to the first researcher.

```js
post_message({receivers: ["researcher@acme"], content: "Read Acme's annual report"})
post_message({receivers: ["researcher@contoso"], content: "Read Contoso's annual report"})
post_message({receivers: ["researcher@acme"], content: "Check Acme's revenue figures"})
```

The address combines the role and name, such as `researcher@acme`. A name
matching the role uses its short address, such as `researcher`. Other names
use up to 32 lowercase letters or digits with single hyphens between groups.
Use non-sensitive names because addresses appear in the Board and local history.

An optional `config.json` beside `PLAYBOOK.md` sets `maxMembers` for the whole
Board, excluding the Leader. Each role can set its own limit in its
[configuration](sessions.md#role-harnesses). Both apply to direct work and
subscriptions. Neither limit reserves places for particular roles.
Teamwork reserves a slot when the first task for a name enters the queue.
Joined members retain slots across activations, even when idle or faulted.
On reentry, the current Playbook's roles and limits apply in roster order.
If a direct post exceeds capacity or names an unknown address, Teamwork rejects
the entire post before reserving slots and alerts Main when a peer is blocked. Follow-ups, answers and
[session recovery](sessions.md#recovering-one-member) retain the same identity.

The first member assigned to a role is its default subscriber. When several
members share the role, Teamwork first checks for a unique address in Main’s
latest directed `message` for that role and task. Otherwise it checks earlier
posts of kind `message` on this
Board, including posts from previous activations. If exactly one member of
that role published under the same `task`, the notice goes to that member. For example, a
failed check on a UI patch goes back to its author even if the API developer
joined first. Missing or ambiguous matches use the default subscriber.
If a post arrives before anyone is assigned, Teamwork normally creates a
member named after the role.
For an unstaffed role with a zero limit,
the notice goes to the Leader. When the remaining new subscribers cannot
all fit, existing members still receive the post and the Leader gets one
notice naming the unresolved roles. The Leader chooses how to use the
remaining places. A quota error identifies the limit and any existing members
of the requested role. Queue work for a suitable member even at capacity.
Idle members still count.

When no role matches or delegation is unavailable, Main handles the work
directly as Leader within its permissions.
Explain the constraint and publish relevant evidence. Preserve human approvals
and report any independent check that cannot be completed. Check `read_members`
for assigned addresses. A member's `joinedAt` appears once
it joins the Board. To direct a post to another member, include
its ID when assigning work to that member.

### Runtime errors

[PlaybookError](../core/src/errors.ts) defines errors a caller can act on.
Core exposes `error.code`. Tool failures and Leader notices include the
same code in brackets so text-only hosts preserve it.

| Code | What the Leader can do |
| --- | --- |
| `GOAL_QUOTA_EXCEEDED` | Finish an existing goal before adding another. |
| `UNKNOWN_GOAL` | Read the exact open entry from `read_goals`. |
| `MEMBER_QUOTA_EXCEEDED` | Reuse a suitable member or ask Main to handle the constraint. |
| `SUSPECTED_LOOP` | Check the cited post and issue new work only if needed. |
| `UNKNOWN_MEMBER` | Look up role IDs and member addresses with `read_members`. Ask Main about missing roles. |

### Dispatch

A [Member](../core/src/runtime/member.ts) has stable `metadata` (address,
name and identity), a `spec` referencing its role and a live `status`.
[Teamwork](../core/src/runtime/teamwork.ts) holds one BoardManager, MemberManager and
ClientRegistry per Main Session. The [MemberManager](../core/src/runtime/manager.ts)
indexes roles by `playbook/role` and controllers by `playbook/role/name`.
A local roster resolves short addresses and enforces quotas and topic subscriptions. The Board pushes each stored message to its selected recipients.
A member's [MessageSource](../core/src/runtime/source.ts) snapshots the routed
post, inserts it in the member's queue and schedules reconciliation. Each [Controller](../core/src/runtime/controller.ts) serializes
one member's inbox and tracks its heartbeat and batch state. The host drives
Main's turns. Each Board's Leader has its own queue. Direct messages, watches,
review reminders, faults and idle notices reach that queue. Internal notices
create no Board posts. A shared MainClient serializes delivery across teams.
Only delegated work counts toward team activity, so delivering the idle
notice cannot trigger another idle notice. Each backend chooses how to execute a batch inside `Client.run`.

```mermaid
flowchart LR
  B[(Board)] -->|Direct or watch| M[MemberManager]
  M -->|Route by address| Q[MessageSource per member]
  Q -->|Ordered queue| C[Controller per member]
  M -->|Internal notice| Q
  C -->|One batch| R[Client.run]
  C -.->|Same task and direct| S[Optional Client.steer]
  S -.->|Current turn only| H
  R -->|Resume or start| H[Native Codex, DSH or ACP]
  H -->|Member tools| B
  R -->|Outcome| C
  C -->|Failure notice| Q
  R -->|MainClient| L[Existing Leader session]
```

`read_members` reports each member's `phase` (`idle`, `queued`, `running`
or `faulted`) and `pending` count. During a turn, `current.phase` changes
from `dispatched` to `working` on receipt. A running member can already
have pending work. An unconfirmed execution blocks that member for this activation.

Codex or DSH supplies native factories to the session's
[ClientRegistry](../core/src/runtime/client.ts). ACP registers a factory for each
role with a resolved external command. Role identities include the Playbook name.
On first delegated dispatch the Controller calls `clients.create(member)`. It reuses that
Client for each serial `client.run({ playbook, heartbeat, batchId, input, signal })`. The backend
applies execution settings, attaches tools and
[reuses a session when possible](sessions.md#recovering-one-member).
A replacement session keeps the same Client. On host shutdown, Teamwork cancels
active turns and awaits `client.close()` for every initialized member.
Reopening the Board creates fresh Clients on demand.

Each member has one queue and runs one batch at a time. Different members can
work in parallel. Each idle member takes pending messages together. The
MessageSource orders the queue by `createdAt`, preserving arrival order
on ties. The Controller decides how to deliver each item when consuming that queue.
A pending offer must settle before the next decision. A declined direct
message keeps subsequent direct updates to the same task behind it.
Updates to other active tasks can still reach the current turn.

- After pickup, a direct post with a `task` in the current execution's task
  set can enter that turn through the Client's optional `steer(input)`.
  A batch can have several tasks. Matching uses the published message's task,
  including one inherited from a reply.
- Watch-only messages, other tasks and messages without a task wait for the
  next batch. The same applies if the backend lacks steering or declines it.
- The Controller serializes offers and waits for the outstanding decision
  before dispatching more work. Acceptance adds the message to the current
  batch and its loop trace. An uncertain outcome alerts the Leader to check
  the post and prior effects. Teamwork never resends that message automatically.

See [backend delivery](sessions.md#turn-completion) for the available paths.

A failed turn records a failure and alerts the Leader. The Controller
never retries that batch. If the backend confirms execution has stopped,
later work can run immediately. If it cannot confirm this, it rejects with
`ExecutionUnconfirmed`. The Controller blocks that member alone. Check the
old execution and side effects before assigning overlapping work.

## Heartbeat

Time is a first-class trigger for agent behavior. One timer per activation
checks members every 30 seconds and stops on exit. These intervals belong
to Teamwork. Playbook authors do not configure a schedule.

- A member that received a batch gets a reminder after ten minutes without
  a progress report. Faulted members are skipped.
  The reminder is coalesced until delivery and cleared on a report or when the
  batch ends. A delayed delivery starts a fresh interval.
- The Main Member reviews the team while work is running or queued for execution.
  Open goals alone trigger no reminder.
  Reading Members, Goals or listing or searching Messages counts as review.
  After ten minutes without a review or reminder, the host gets a review
  prompt. Ordinary chat does not defer it.
- Idle members stay idle even if they never called `read_messages`.
- Send `kind: "progress"` with content for an update.

Timer checks run without model calls. DSH can steer the root and deliver
a member prompt before a step. Native Codex and ACP members receive pending
prompts on a subsequent Teamwork tool response. Codex buffers a Leader
prompt for `codex_wait` and drops it after review. A timer cannot restart a stopped Codex turn.

## Loop Guard

Independent assignments have no lifetime dispatch limit. Teamwork follows
direct messages and watch notifications from a batch to its recipients. It counts the
same author, topic and recipient along that path. Combining inputs takes
the maximum count per edge and maximum depth across parents, so parallel
requests do not add up to a cycle.

The third occurrence warns the Leader. The fifth occurrence or hop 20
stops that wakeup and alerts the Leader. The original post stays readable.
Other recipients and independent assignments continue. The Leader reads the
cited post, checks prior effects and can explicitly assign fresh work.

## When the Leader acts

Once all queues drain and turns settle, the Leader can inspect member results,
questions and Board evidence. Idle describes the scheduler. Only the Leader
can judge the goal and decide to delegate more work, request input, report a
blocker or deliver. The host determines how that decision gets a model turn.

### DSH Leader

The DSH plugin steers the root agent when a notice arrives. The Leader can
end its turn while waiting. Subscribed members continue running independently.

### Codex Leader

The [Leader Skill](../plugins/codex/plugin/skills/teamwork/SKILL.md) keeps
the turn open for required work. Call `codex_wait` without arguments.
It returns on a notice, child request, idle state or timeout
(default 45 seconds). Repeat after a timeout while required work remains.
The server buffers notices until a live wait collects them. After an interrupted
wait, inspect `read_members`.

Every wait returns `busy`, `notices` and `native`. Notices are consumed
once. Check pending invitations, idle children that need a turn and faulted
bindings. A busy reply with empty lists needs no intervention. Use
`read_messages` for missing context and `read_members` for results and
fault details.

For advisory work, start the assigned child and continue the conversation.
Only on a new turn or member update, use `codex_wait` with `seconds: 0` to
collect buffered notices immediately. Use the referenced Board post to
identify the original assignment. A finished Codex turn needs new input to
run the Leader again. A post to a new or parked subscriber queues the full message
and wakes a waiting Leader to start or resume that child.

### Host shutdown

Members finish turns independently. The Leader can work with another team
while the first team is busy or idle. Host shutdown releases live clients
and Board writers. A later write reopens the same Board with a new
activation ID. Main returns as Leader. The runtime restores shared evidence
and private session references without replaying work, subscription
notifications or approvals. On the next assignment or wakeup,
the [member harness](sessions.md#reopening-a-board) tries to resume the
session saved for that identity.
See the [recovery tests](../core/test/boards.test.mjs).

[Core tests](../core/test/teamwork.test.mjs) cover routing, access,
batching, questions, reminders, loop detection and cancellation. The [host tests](sessions.md#verification)
exercise how those decisions reach real plugin interfaces.
