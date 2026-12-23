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
validates their tools and subscriptions and binds a new [PlaybookRun](../core/src/runtime/index.ts)
to the conversation. A definition can serve many conversations. Each activation
opens the Board for the harness, Main Session ID and Playbook name. It
owns its questions, queues, timers and live subscriptions. Two conversations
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
an empty file. A JSON override replaces every field. Tool directories
contribute distinct filenames across layers, with the same precedence
for duplicate paths. No `extends` declaration is needed.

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

**Current** combines the latest roster with open goals and messages derived
from **History**. History records the acting member, role, time, activation,
zone and operation. Use `board_history` to page through operations in order,
passing `next` as `after`. This read adds no entry to its own result stream.
The Board stores shared content in full even when observation is disabled.
Private prompts, results, questions and permissions stay outside the Board.

The current conversation joins first as `main`, the Main Member. Its default
role is Leader. Only this member can act as Leader. Temporary cover changes
its active role while preserving its identity, oversight and access to Leader
operations. It consumes no member slots. A member's global identity combines the
Playbook, role and member names. For example, `patch-review/developer/api`
uses the address `developer@api`. Main keeps `patch-review/leader/main`
through coverage. Each Board tracks membership, limits and operations
independently. Every member can read three zones.

- **Members** — `board_members` lists members who have joined, with their
  addresses, roles, states, join times, last wake times and the most recent
  activity, progress report and heartbeat timestamps. Binding a member
  can precede its first wake. Receiving a batch advances its last wake time.
- **Goals** — `board_goals` lists open goals in creation order. The
  first activation adds its goal. Reopening reuses an exact open goal or
  attempts to add a new one. A full Board remains accessible. Each has only `text` and `createdAt`. Only the
  Leader can use `board_add_goal({text: "Verify the CSV fix"})` and pass
  an exact entry to `board_complete_goal` when finished. Playbook `maxGoals`
  is a positive safe integer, default 5. When full, adding a goal fails
  without removing an older one. Goals can coexist. Participants decide
  from context which still apply.
- **Messages** — roles publish original evidence through their declared
  tools. These `collaboration` posts can trigger topic subscriptions.
  A `progress` post shares an update with no automatic routing. Each post
  records the member's local address in `sender` and the role used to publish
  in `role`. For example, when the Main Member covers Developer, its posts
  have `sender: "main"` and `role: "developer"` even after it returns to Leader.

Reading any zone leaves the queues unchanged. For example, when priorities
change, the Leader can update Goals and separately assign the next task to
`developer@api`. Other members can check Goals when they next need context.

### Reading messages

The Board preserves the full history of collaboration. Members consume
only the context they need. Messages have no time to live (TTL). Paging
and previews limit what a member receives in one call without discarding
the original evidence.

`board_list` and `board_search` return available topics, the caller's
subscriptions and a page of message previews. Filter by exact `sender`,
`role`, `topic` or `kind`. For example, `board_list({sender: "developer@api"})`
shows one member's work. `board_list({role: "developer", kind: "progress"})`
includes all developers' updates, including those from a covering Leader.
`board_search` requires a case-insensitive substring `query` and searches
the full post, including text beyond the preview.

By default a page contains the latest 20 matches, oldest first. Set `limit`
from 1 to 50. The serialized `messages` array fits in 8192 UTF-8 bytes, so
a page can be shorter. Keep the same filters and pass the returned `before`
for older matches or `after` for newer ones. These mutually exclusive post
IDs exclude the anchor post and appear only when more matches exist in
that direction.

Use `board_read({id})` to verify the original `input`. The full post also
includes `createdAt`, `sender`, `role`, `topic`, `kind` and `id`. Joining late,
reading and searching leave subscriptions unchanged.

### Publishing messages

A role contributes through its own `tools/*.md` files. For example, the
[developer](../examples/patch-review/roles/developer/ROLE.md) uses
[submit-change](../examples/patch-review/roles/developer/tools/submit-change.md).
The harness binds the author and topic, validates the object against the
writer's JSON Schema 2020-12 and appends a snapshot. Each topic has one
writer. Invalid writes leave history and recipient queues unchanged.
The loader rejects legacy grants, duplicate writers and unknown subscriptions.

### Who wakes on a post

1. Activation binds the exact topics in each role's `subscribe` list before
   any child starts. An omitted list means no Board wakeups.
2. [Board](../core/src/board/index.ts) commits each post to the
   Board's History, then sends its ID, author and topic once to each
   matching subscriber except the author in the publishing role. An unsubscribed role can still
   look up the post later.
3. A member's notification enters its serial inbox. A Leader's notification
   becomes a host notice. Direct assignments, questions, answers, failures
   and idle notices have separate delivery paths.

Every role receives the Playbook's nonempty `authority/{act,inform,consult}.md`
instructions before working, including on subscription wakeups. These are
model instructions. The harness still enforces its own permissions. A post
cannot substitute for human approval.

## From an inbox to a turn

A role declares instructions, collaboration tools and execution settings.
A member keeps its address across activations and has one serial inbox per activation.
Main alone holds the implicit Leader role. Delegate specialist work by default,
including simple edits. Reuse a suitable member by name and queue work when
busy. Start another member for independent work within capacity. For example, two reports can use separate
researchers. A follow-up on the first report goes back to the first researcher.

```js
playbook_delegate({role: "researcher", name: "acme", task: "Read Acme's annual report"})
playbook_delegate({role: "researcher", name: "contoso", task: "Read Contoso's annual report"})
playbook_delegate({role: "researcher", name: "acme", task: "Check Acme's revenue figures"})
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
members share the role, Teamwork checks earlier collaboration posts on this
Board, including posts from previous activations. If exactly one member of
that role published under the same nonblank `input.task` and, when supplied,
the same `input.revision`, the notice goes to that member. For example, a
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
one role’s instructions and Board writers at a time. Switching leaves
member assignments intact and has no effect on future routing after
returning. Human approvals and independent checks still apply. Check
`playbook_status` for assigned names, including queued work, and `board_members`
for the members who have joined. To direct a post to another member, include
its ID when assigning work to that member.

### Runtime errors

[PlaybookError](../core/src/errors.ts) defines errors a caller can act on.
Core exposes `error.code`. Tool failures and Leader notices include the
same code in brackets so text-only hosts preserve it.

| Code | What the Leader can do |
| --- | --- |
| `GOAL_QUOTA_EXCEEDED` | Finish an existing goal before adding another. |
| `UNKNOWN_GOAL` | Read the exact open entry from `board_goals`. |
| `MEMBER_QUOTA_EXCEEDED` | Check the limit and queue work for an existing member. Cover only if delegation is unavailable. |
| `SUSPECTED_LOOP` | Read the cited post and check `playbook_status.loops` for held notifications. |
| `UNKNOWN_LOOP` | Refresh the list before resolving a hold. |
| `UNKNOWN_ROLE` | Choose a role declared by the active Playbook. |
| `UNKNOWN_MEMBER` | Look up the assigned address with `playbook_status`. |

### Dispatch

Each member has one queue and runs one batch at a time. Different members can
work in parallel. An idle member takes pending inputs together. During a
batch, Teamwork chooses when to deliver each new input. Neither the Playbook
nor the caller selects a delivery mode.

- **Follow-up.** A new assignment waits for the next batch, even when the
  Leader reuses a member name. Subscription posts with a nonblank string
  in `input.revision` also wait. A reviewer finishing v1 can read tools and
  report v1 without consuming the notification to check v2.
- **Steering.** An answer to a question from the current batch can reach the
  member while it works. An unversioned subscription hint can too if it carries
  the same nonblank string in `input.task` as a post that started this
  batch or that the member published during it. The hint points to the
  original Board post. Topic or member identity alone cannot establish
  this connection. Without a matching reference the hint stays queued.
- **Reminders.** A heartbeat can add context to the next member interaction.
  Publishing progress never schedules work.

The [host adapter](sessions.md#turn-completion) takes eligible updates in
arrival order at the next available delivery point. Only then do they leave
the queue. If the member yields first, unclaimed inputs remain available
for the next batch. Steering never starts a competing turn, cancels a tool
or changes approval requirements. Subscription updates retain their
[loop history](#loop-guard).

A member blocked on a decision calls `playbook_ask` and can yield. The Leader
uses project evidence or asks the user in the original conversation.
`playbook_answer` consumes a question ID once. An answer for a previous
batch goes to the original member as a follow-up. An open question
suppresses the generic idle reminder.

A failed turn records a failure and alerts the Leader. Inspect `playbook_status`
and any side effects before retrying. The failed batch is never replayed
automatically.

## Heartbeat

Time is a first-class trigger for agent behavior. One timer per activation
checks members every 30 seconds and stops on exit. These intervals belong
to Teamwork. Playbook authors do not configure a schedule.

- A member that received a batch gets a reminder after ten minutes without
  a progress report. Idle, faulted and waiting-for-answer members are skipped.
  The reminder is coalesced until delivery and cleared on a report or when the
  batch ends. A delayed delivery starts a fresh interval.
- The Main Member reviews the team while work is running or runnable, questions
  are open or notifications are held, including during temporary cover.
  Open goals alone trigger no reminder.
  Reading Members, Goals or listing or searching Messages counts as review.
  After ten minutes without a review or reminder, the host gets a review
  prompt. Ordinary chat does not defer it.
- `playbook_progress` with `text` publishes a progress report. Members supply their
  current batch. The Main Member supplies text alone. A textless batch update
  only maintains liveness. Board activity, transport liveness, a progress
  report and the timer firing are distinct signals.

Timer checks run without model calls. DSH can steer the root and deliver
a member prompt before a step. Native Codex and ACP members receive pending
prompts on a subsequent Teamwork tool response. Codex buffers a Leader
prompt for `playbook_wait` and drops it after review. A timer never assigns
a new batch or starts a stopped Codex turn.

## Loop Guard

Independent assignments have no lifetime dispatch limit. Teamwork follows
automatic subscription hops from a batch to its recipients. It counts the
same author, topic and recipient along that path. Combining inputs takes
the maximum count per edge and maximum depth across parents, so parallel
requests do not add up to a cycle.

The third occurrence warns the Leader. The fifth occurrence or hop 20
holds that notification before dispatch. This is a heuristic. The Leader
judges progress from the original posts. Other recipients and independent
assignments continue. Inspect `playbook_status.loops` and call `playbook_resolve_loop`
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
It returns on a notice, child request, open question, idle state or timeout
(default 45 seconds). Repeat after a timeout while required work remains.
The server buffers notices until a live wait collects them. After an interrupted
wait, inspect `playbook_status`.

The first wait, status changes and new notices return full status. When status
is unchanged and no notices arrived, `unchanged: true` omits the roster and
joined children. The reply still includes `busy`, questions, held loops and
native requests to spawn, resume or inspect a fault. Use `playbook_status`
for all details, including [releasable children](sessions.md#releasing-an-idle-child).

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
notifications, questions or approvals. On the next assignment or wakeup,
the [member harness](sessions.md#reopening-a-board) tries to resume the
session saved for that identity.
See the [recovery tests](../core/test/boards.test.mjs).

[Core tests](../core/test/teamwork.test.mjs) cover routing, access,
batching, questions, reminders, loop detection and cancellation. The [host tests](sessions.md#verification)
exercise how those decisions reach real plugin interfaces.
