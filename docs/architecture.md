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
effective `PLAYBOOK.md`. Listing creates neither a PlaybookRun nor a Board.
Activation loads the selected Playbook and all declared roles,
validates their configuration and watches and binds a new [PlaybookRun](../core/src/runtime/index.ts)
to the conversation. A definition can serve many conversations. Each activation
opens the Board for the harness, Main Session ID and Playbook name. It
owns its queues, timers and live subscriptions. Two conversations
using the same Playbook in the same checkout have independent Boards. A post in
one conversation cannot wake a subscriber in the other.

The original request stays with the Leader. The Leader chooses a goal safe to
share. Each member receives [role guidance](../core/src/runtime/guidance.ts),
the goal and its own incoming work. Its harness resolves referenced skills.
A [session binding](sessions.md) lets the host preserve private working
context when possible. The member's address survives a session replacement.

A Playbook is a reusable definition. Use `playbook_list` to discover one and
`playbook_activate` to start a run by name. Other `playbook_*`
tools operate on that run. Status and observation identify the definition
by `playbook` and the journal distinguishes runs by `activationId`.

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
    I([Idle]) -->|Direct / Watch / Heartbeat| R([Running])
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

The current conversation joins first as `main`, the Main Member. Its default
role is Leader. Only this member can act as Leader. Temporary cover changes
its active role while preserving its identity, oversight and access to Leader
operations. It consumes no member slots. A member's global identity combines the
Playbook, role and member names. For example, `patch-review/developer/api`
uses the address `developer@api`. Main keeps `patch-review/leader/main`
through coverage. Each Board tracks membership, limits and operations
independently. Every member can read three zones.

- `read_members` returns `roles` and `members` in one snapshot. Each role
  lists its `id`, `description`, `watch` topics, `assigned` count and optional
  `maxMembers`. The implicit Leader uses the Playbook description and watches.
  Use the description to find the right role, then address an existing
  member by ID or post a matching topic. For example, a developer can
  publish `changes.ready` when the reviewer watches that topic, even with
  `assigned: 0`. A zero limit disables delegation. An omitted limit
  leaves capacity subject to the Board's top-level `maxMembers`, which
  excludes the Leader. Each assigned member has one entry in `members`,
  including during first dispatch. Only Main gets results, failure details,
  fault IDs and held loops.
- `read_goals` lists open goals in creation order. Only Main uses
  `write_goal({action:"add",text})` or `write_goal({action:"complete",text,createdAt})`.
  Goal changes do not wake members.
- `read_messages` and `post_message` share evidence and coordinate work.
  Codex, DSH and ACP use the same names and arguments.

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
publication. Once the Board has stored the message, it delivers references.

1. Direct addresses work without watches. Main can start a new member
   by addressing it. Other members address existing members or `main`.
2. `watch` on a role or the Leader matches the exact message topic.
   A receiver in that role satisfies its watch. Deduplicate by member and
   exclude the sender. A capacity problem goes to Main.
3. A [heartbeat](#heartbeat) can prompt a check for missed references.

Codex checks each call against the active seat. DSH and ACP expose the
tools available to the bound member. Only Main can change goals.

## From an inbox to a turn

A role declares instructions, optional watches and execution settings.
A member keeps its address across activations and has one serial inbox per activation.
Main alone holds the implicit Leader role. Delegate specialist work by default,
including simple edits. Reuse a suitable member by name and queue work when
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
New names over the limit are rejected before queueing. Follow-ups, answers and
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
For an unstaffed role currently covered by the Leader or with a zero limit,
the notice goes to the Leader. When the remaining new subscribers cannot
all fit, existing members still receive the post and the Leader gets one
notice naming the unresolved roles. The Leader chooses how to use the
remaining places. A quota error identifies the limit and any existing members
of the requested role. Queue work for a suitable member even at capacity.
Idle members still count. A notice never changes the active role.

Main can cover a role temporarily only when delegation is unavailable. Examples
include a zero limit, no usable member and no free slot, or an unavailable
backend. Task size and convenience alone never justify coverage. The Leader
judges whether a constraint applies. Give a brief, non-sensitive reason.
Core rejects missing or blank reasons before changing roles.
`playbook_cover({role:"developer", reason:"Role maxMembers=0"})` records
the reason in Board history. Use `playbook_cover({role:"leader"})` to return
without a reason. Report a blocked independent check when nobody else can
perform it. Switching roles cannot make Main an independent checker.

The same conversation takes on
one role’s instructions at a time. Switching leaves
member assignments intact and has no effect on future routing after
returning. Human approvals and independent checks still apply. Check
`read_members` for assigned addresses. A member's `joinedAt` appears once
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
| `MEMBER_QUOTA_EXCEEDED` | Check the limit and queue work for an existing member. Cover only if delegation is unavailable. |
| `SUSPECTED_LOOP` | Read the cited post and check `read_members.loops` for held notifications. |
| `UNKNOWN_LOOP` | Refresh the list before resolving a hold. |
| `UNKNOWN_ROLE` | Choose a role declared by the active Playbook. |
| `UNKNOWN_MEMBER` | Look up the assigned address with `read_members`. |

### Dispatch

A [Member](../core/src/runtime/member.ts) has stable `metadata` (address,
name and identity), a `spec` referencing its role and a live `status`.
MemberManager keeps one [Controller](../core/src/runtime/controller.ts) per
member. The Controller owns the inbox, heartbeat and execution state.
The host drives Main's turns.

`read_members` reports each member's `phase` (`idle`, `queued`, `running`
or `faulted`) and `pending` count. During a turn, `current.phase` changes
from `dispatched` to `working` on receipt. A running member can already
have pending work. A binding fault blocks subsequent turns until recovery.

At activation, Codex or DSH supplies the default native factory to a
[RunnerRegistry](../core/src/runtime/runner.ts). ACP registers a factory for each
role with a resolved external command. Each activation has its own registry.
For each batch the member's Controller calls `runners.create(member)` and then
`runner.run({ batchId, input, signal })` once. The backend applies the
execution settings, attaches the tools and
[reuses a session when possible](sessions.md#recovering-one-member).
The Runner finishes with that turn. The next turn gets a new Runner even
when it resumes the same session.

Each member has one queue and runs one batch at a time. Different members can
work in parallel. Each idle member takes pending references together.
A message arriving during a turn remains queued for the next turn,
even when a member reads it before finishing. A blocked member can send
a question to the member who can help and yield. A reply starts another
turn when needed.

A failed turn records a failure and alerts the Leader. Inspect `read_members`
and any side effects before retrying. The failed batch is never replayed
automatically.

## Heartbeat

Time is a first-class trigger for agent behavior. One timer per activation
checks members every 30 seconds and stops on exit. These intervals belong
to Teamwork. Playbook authors do not configure a schedule.

- A member that received a batch gets a reminder after ten minutes without
  a progress report. Faulted members are skipped.
  The reminder is coalesced until delivery and cleared on a report or when the
  batch ends. A delayed delivery starts a fresh interval.
- The Main Member reviews the team while work is running, queued or held, including during temporary cover.
  Open goals alone trigger no reminder.
  Reading Members, Goals or listing or searching Messages counts as review.
  After ten minutes without a review or reminder, the host gets a review
  prompt. Ordinary chat does not defer it.
- A successful turn that missed a referenced original gets one
  idle catch-up after ten minutes. Opening originals clears those reminders.
  No catch-up runs for a failed batch. Completed work and open goals by
  themselves never wake idle members. An idle check asks for verification
  of prior effects before acting. It does not retry the assignment.
- Send `kind: "progress"` with content for an update.

Timer checks run without model calls. DSH can steer the root and deliver
a member prompt before a step. Native Codex and ACP members receive pending
prompts on a subsequent Teamwork tool response. Codex buffers a Leader
prompt for `playbook_wait` and drops it after review. A timer cannot restart a stopped Codex turn.

## Loop Guard

Independent assignments have no lifetime dispatch limit. Teamwork follows
direct messages and watch notifications from a batch to its recipients. It counts the
same author, topic and recipient along that path. Combining inputs takes
the maximum count per edge and maximum depth across parents, so parallel
requests do not add up to a cycle.

The third occurrence warns the Leader. The fifth occurrence or hop 20
holds that notification before dispatch. This is a heuristic. The Leader
judges progress from the original posts. Other recipients and independent
assignments continue. Inspect `read_members.loops` and call `playbook_resolve_loop`
with the hold ID and action `resume` to enqueue it once with a fresh trace,
or `stop` to discard just the notification. The Board retains the post.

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
the turn open for required work. Call `playbook_wait` without arguments.
It returns on a notice, child request, idle state or timeout
(default 45 seconds). Repeat after a timeout while required work remains.
The server buffers notices until a live wait collects them. After an interrupted
wait, inspect `read_members`.

Every wait returns `busy`, `notices`, `native` and `loops`. Notices are
consumed once. Pending invitations, requests to resume idle children,
faulted bindings and held loops stay visible until handled. A busy reply
with empty lists needs no intervention. Use `read_messages` for the original
posts and `read_members` for results, fault details and
[releasable children](sessions.md#releasing-an-idle-child).

For advisory work, start the assigned child and continue the conversation.
Only on a new turn or member update, use `playbook_wait` with `seconds: 0` to
collect buffered notices immediately. Use the referenced Board post to
identify the original assignment. A finished Codex turn needs new input to
run the Leader again. A post to a new or parked subscriber queues the hint
and wakes a waiting Leader to start or resume that child.

### Ending an activation

Delivering a result leaves the Playbook available for follow-ups. `playbook_exit`
cancels routing and releases the Board writer. The Leader also closes or
interrupts native Codex children through Codex. Switch by exiting first.
Returning after exit or a host restart opens the same Board with a new
activation ID. Main returns as Leader. The runtime restores shared evidence
and private session references without replaying work, subscription
notifications or approvals. On the next assignment or wakeup,
the [member harness](sessions.md#reopening-a-board) tries to resume the
session saved for that identity.
See the [recovery tests](../core/test/boards.test.mjs).

[Core tests](../core/test/teamwork.test.mjs) cover routing, access,
batching, questions, reminders, loop detection and cancellation. The [host tests](sessions.md#verification)
exercise how those decisions reach real plugin interfaces.
