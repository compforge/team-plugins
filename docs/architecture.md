# How a Team pursues a goal

In [patch-review](../examples/patch-review/TEAM.md), a user asks for a fix
and evidence that the fix works. The Leader gives the developer one assignment.
The Team defines the review criteria and each role's subscriptions.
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
and tests refer to the latest revision. Another Team can use the same runtime
with different roles, topics and completion criteria.

## From a definition to a live Team

Ordinary requests stay with the current agent. For a goal that needs several
roles, the agent can match the request against Team descriptions.
[Discovery](../packages/core/src/loader.ts) looks for
`.agents/teams/<name>/TEAM.md` under the project and the user's home.
Listing Teams creates neither a TeamRun nor a Board. Equal names require an
explicit source. Activation loads the selected Team and all listed members,
validates their grants and binds a new [TeamRun](../packages/core/src/runtime.ts)
to the conversation. A definition can serve many conversations. Each activation
owns its goal, Board, questions, queues and dispatch budget. Two conversations
using the same Team in the same checkout have independent Boards. A post in
one conversation cannot wake a subscriber in the other.

The original request stays with the Leader. The Leader chooses a goal safe to
share. Each member receives [role guidance](../packages/core/src/guidance.ts),
the goal and its own incoming work. Its harness resolves referenced skills.
Teamwork shares published messages and results while each session keeps its own
history. [Session bindings](sessions.md) determine where each role runs.

## Board contract

A role declares what it can see, what it can publish and what should wake it.
The [reviewer](../examples/patch-review/members/reviewer.md) can inspect both
channels and publish only to `reviews`.

```yaml
board:
  read: [changes, reviews]
  write: [reviews]
  subscribe: [changes.ready]
```

The [Team Spec](https://github.com/compforge/teams/blob/main/spec/agent-teams-spec.md#board)
applies to the Leader and each member independently. Omitting `board` grants
no access. A declaration requires both lists, either of which may be empty.
Assignments, questions and results also work without a Board declaration.

[TeamBoard](../packages/core/src/board.ts) checks each operation against the
acting role. A reader can list readable channels, read a channel or thread
and change subscriptions. A writer can post to a channel. A reply requires
both grants and stays in the original channel. The reviewer therefore opens
a new post in `reviews` and includes the revision it inspected.

### Who wakes on a post

1. Activation registers initial subscriptions before any member runs. A
   subscription matches an exact `channel.event` and requires channel read
   access. The first `changes.ready` can start a reviewer or reach a waiting
   [native Codex child](sessions.md#codex-conversation-and-subagents).
2. After storing a post, TeamBoard combines topic subscribers with prior
   authors in that thread who have read access. It removes the sender and
   sends one hint per recipient. Identical text in two posts creates two
   events. Unsubscribing changes future topic matches and preserves thread
   participation.
3. A member's hint goes to its inbox. A Leader's hint becomes a host notice.
   The hint identifies the thread so the recipient can fetch the relevant
   content with `board_read` and page forward with `after`. Reading alone
   does not subscribe the reader.

Routing follows writes through this activation's in-memory Board. A change
on disk, a private model response or a post to another Board causes no wake.

## From an inbox to a turn

Assignments, hints and answers all enter the same per-member queue.
`team_delegate` acknowledges queueing. An idle member takes the pending batch.
Work that arrives during that turn waits for the next batch. Different roles
can run concurrently within host capacity. This lets a fast reviewer request
changes while the developer is still finishing, without starting a competing
developer turn.

A member blocked on a decision calls `team_ask` and can yield. The Leader
uses project evidence or asks the user in the original conversation.
`team_answer` consumes the question ID once and queues the reply for the
asking role. Other roles can keep working. An open question suppresses the
generic idle reminder.

Each dispatch spends one unit from a finite budget so a cycle of subscriptions
cannot run indefinitely. If another batch needs a unit and none remain,
TeamRun pauses dispatch, reports the blocker and lets running turns settle.
A failed turn records a failure and alerts the Leader. Inspect `team_status`
and any side effects before retrying. The failed batch is never replayed
automatically.

## When the Leader acts

Once all queues drain and turns settle, the Leader can inspect member results,
questions and Board evidence. Idle describes the scheduler. Only the Leader
can judge the goal and decide to delegate more work, request input, report a
blocker or deliver. The host determines how that decision gets a model turn.

### DSH Leader

The DSH plugin steers the root agent when a notice arrives. The Leader can
end its turn while waiting. Subscribed members continue running independently.

### Codex Leader

The [Leader Skill](../packages/codex/plugin/skills/teamwork/SKILL.md) keeps
the turn open with `team_wait`. The server buffers notices even if they arrive
before the call. A wait returns current status and drains notices on a
notification, open question, pause, idle state or timeout (up to 45 seconds).
Wait again for required work. After an interrupted wait, inspect `team_status`.
For advisory work, start the assigned child and continue the conversation.
On the next turn or member update, `team_wait` with `seconds: 0` drains
buffered notices immediately even while unrelated work is still running.
Use the referenced Board thread to identify the original assignment.
A finished Codex turn requires new input to run the Leader again. Native
children waiting in `team_next` can receive Board events independently.
For a new or idle subscriber, the first matching post wakes the Leader to
start or resume that child. The child receives the queued hint directly.

### Ending an activation

Delivering a result leaves the Team available for follow-ups. `team_exit`
cancels routing and closes the Board. The Leader also closes or interrupts
native Codex children through Codex. Switching Teams
requires exiting first. A fresh activation has a fresh identity. Losing the
host process also loses the activation, even when the harness retains a
transcript.

[Core tests](../packages/core/test/teamwork.test.mjs) cover routing, access,
batching, questions, budget and cancellation. The [host tests](sessions.md#verification)
exercise how those decisions reach real plugin interfaces.
