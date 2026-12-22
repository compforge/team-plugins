# Inspecting a Playbook

[Install the CLI](../README.md#install-the-cli) and run `teamwork view` to open
the Inspector in your default browser. If the browser fails to launch, open
the printed URL on the same machine. Use `teamwork inspect` to skip browser launch.

The server binds to IPv4 loopback on a random
port, checks the Host and requires a random path. Treat the URL as private.
Stop it with Ctrl+C. The page polls the session catalog every two seconds
while visible and reloads changed Boards and recordings. Use Auto-refresh to pause.

## Find a Board

The Inspector opens **Boards** for the Codex harness. Each row identifies a
Playbook and its Main Session. Repeated activations of that Playbook in the
same session share one Board. Use the Playbook, Main Session and update time
filters to narrow the list. Select a row to open **Current**, or choose
**History** to see operations. `teamwork view <session>` opens the most
recently updated Board for that session. Pass `--harness dsh` to `view`,
`inspect` or `board` to read DSH Boards.

## Reading the Board

**Current** shows three zones even when observation is off.

- **Members** shows the local address, global identity, state and activity
  times. Select a member to see their operations in History. The Leader
  keeps the address `main` and identity `<playbook>/leader/main` while
  covering another role. Two developers named `api` and `ui` have distinct
  identities and can work in parallel.
- **Goals** lists open goals in creation order. Completing a goal removes
  it from Current and records the completion in History.
- **Messages** shows published posts in order. Filter by publisher, kind
  or topic, search any message field, copy a post or export visible messages
  as Markdown. These controls apply only to messages. HTML and external
  media stay inert. Select **History** on a message to see operations that
  reference its ID. **Timeline** opens its originating activation when
  a recording is available.

**History** shows the newest operations first. Filter by actor, zone and
action or search for text, a post ID or an activation ID. Expand **Detail**
to see the full timestamp, role, activation and recorded payload. A read,
list or search can establish that a post was returned. Resolving feedback
or obtaining human approval requires separate evidence.

## Export a Board

```sh
teamwork board
teamwork board <session> --playbook patch-review > current.md
teamwork board <session> --playbook patch-review --kind progress --member developer@api
teamwork board <session> --playbook patch-review --history --format json
teamwork board <session> --playbook patch-review --history --zone goals --action complete
teamwork board --harness dsh
```

Without a session, `board` lists update times, sessions and Playbook names.
When the session has several Boards, specify `--playbook`. The default
export is Current in Markdown. Use `--format json` for structured data
or `--history` for operations in append order. Use `--search` in either view.
`--member` selects a publisher by local address in Current or an actor by
local address or global identity in History. Treat exports as private.

## What a recording covers

When recordings exist, select **Recordings** beside the Board title to inspect its activations. The
**Activations** tab beside **Boards** lists recordings across sessions,
including sessions that have no saved Board. Filter by status or event time
and select a row to open diagnostics. **Open Board** returns to the matching
session and Playbook when a Board exists.

The Codex Leader's MCP server writes
`~/.teamwork/sessions/codex/<thread-id>/events.jsonl`. A thread can host
several activations. Each `activationId` has its own bindings and loop history.
The `playbook.activated` event records the definition name in `playbook`.
A `playbook.closed` event marks the end of the run. Diagnostics count events
within that activation. Reading a recording or Board never wakes a member.
DSH supports Boards without enabling the recorder.

- **Overview** shows batch counts, queued inputs, questions and paused
  notification chains. Select a chain’s post or loop ID to review its origin
  or timeline. Other chains can keep running. Member models are requested
  settings. The native Codex child controls its effective model. A missing close event leaves
  liveness unknown, including after a crash.
- **Graph** is scoped to one activation. Collaboration shows the causes of
  dispatched batches, questions and optional hook events. Board graph links
  publishers, topics and participants. Dashed subscription lines come from
  the Playbook definition. A dispatched edge requires a recorded batch trigger.
  Select a node or expand a route for its events and posts.
- **Timeline** shows parallel activity and ordered events. Click a batch to
  filter the events. Queue time starts at the oldest included input. Pickup
  measures dispatch to the first native `playbook_next` delivery or ACP invocation.
  Work measures pickup to settlement. A reported result ends the batch and
  makes no claim about correctness or task completion.

## Reading the timeline

Each member has its own lane. Two assignments to `developer@api` reuse one
lane, while `developer@ui` has its own. Both can read the same Board. Use
**Longest** to jump to the largest queue, pickup or work interval across
the activation. Parallel intervals can overlap. Adding them together would
overstate elapsed time.

Select a bar or choose a batch from **Focus batch** to zoom to its interval
and see concurrent work. The picker includes short batches that overlap at
the full scale. **Show all** restores the activation. An unfinished interval
ends at the last recorded event. Failure before pickup shows time waiting
for receipt and leaves work unmeasured.

A **Progress report** marker links to a shared Board update. A textless
`member.progress` signal records activity only. A **Reminder** marks the
runtime’s request for a progress update or a Leader review. It cannot
confirm that the participant saw the reminder. **Loop guard** markers
identify a warning, a paused notification or the Leader’s decision to resume
or stop it. Select a marker to see events with the same loop ID.

Select a fault or recovery marker to see both events linked by the same fault
ID when available. Recovery releases the member's queue. Look for a subsequent
binding and receipt to confirm a replacement accepted work. The failed batch
keeps its own outcome.

## Leader coordination

To enable the optional Codex hooks, review the two Teamwork commands in
`/hooks` and trust them if appropriate. The Playbook can run without them.
Overview and `stats` show coordination counts when at least one signal was
recorded. Timeline shows the individual events.

- `leader.action` counts native message, follow-up and interrupt calls to a
  joined member. The Leader must use the child thread ID or the invitation's
  suggested task name. The event identifies the target role and its current
  batch, if any. It does not establish delivery or completion.
- `user.input` captures a text submission in the Leader thread, including
  messages sent when everyone is idle. This makes it possible to distinguish
  a nudge such as “go on” from a decision or a new request by reading the
  conversation in context. The event alone cannot establish approval or intent.

Click **Human inputs** in Overview or filter Timeline by **Human**. Each
marker previews the submission. Expand its row for the full text. Search
matches recorded text. Older recordings and metadata-only events show
**Text not recorded**. `stats` counts submissions. `tail` shows recorded
text in the optional `input` field. Board access and exports exclude
these events. Sharing an instruction with members requires a separate action.

The hook forwards the submitted text or an action and temporary target over
a local Unix socket. Only a live Leader writes events to its journal.
Recording starts after activation and ends at Playbook exit or process shutdown.
The prompt that caused activation usually precedes the listener and is not
backfilled. An active Playbook may also see unrelated follow-ups in the same
thread. The plugin does not read the Codex transcript, record subagent
prompts, or copy the hook envelope, tool arguments, results or paths.
Missing hook trust, unsupported tools, oversized hook payloads and unavailable
sockets can leave gaps.

## Local data

Each Board is saved in
`~/.teamwork/sessions/<harness>/<session>/<playbook>/board.sqlite`.
It preserves shared goals, membership, messages and operation details
independently of the optional recording. Observation settings and journal
redaction apply only to the recording. Keep secrets out of Board content.
Removing the event journal leaves Boards intact. Removing a session directory
also discards every Board saved under it.

The default recording includes Board goals and messages, member results, failures
and questions and answers. With Leader hooks enabled it also includes human
submissions. It omits raw assignments, assembled model prompts, private
transcripts, command lines and child invitations. The writer masks known
credential fields, invitation strings, bearer tokens and common key/value
secrets in submitted text. Free text can still
contain sensitive data. Only share recordings after checking them.

Set `TEAMWORK_OBSERVATION=metadata` in the **MCP server environment** to omit
human input text, goals, message payloads, results and question text, or `off` to disable the journal.
An environment variable in a parent shell must reach that server to take effect.
The CLI reads existing data in either case. Files are owner-only on creation.
There is no automatic expiry. To discard a recording, remove that thread's
`events.jsonl` file after its writer stops. This leaves native sessions intact.

## Event contract

Each line contains one [event](../core/src/observation/events.ts) with an ID,
UTC time, activation ID and type. The activation fingerprint covers loaded
instructions, authority, tools, subscriptions, Playbook limits and resolved role
configuration. It excludes referenced files that the loader has not read.

A `board.published` event records the creation time in `time` and the
publisher’s member ID in `role`. Messages written during temporary coverage
record `main` as author and `asRole` as the role used to publish. Progress
posts have kind `progress` and carry text in `input.text` in full mode.
They trigger no subscriptions. Other posts have kind `collaboration`.

A subscription ties a post ID to a queue ID. `member.dispatched` records the
initial queue IDs of a batch. `member.steered` associates later inputs with
that same batch when an adapter takes them. These triggers carry `steeredAt`
in the summary and appear separately on the graph and timeline. They leave
the queue without adding a dispatch or changing the original source and
pickup time. The same batch ID follows native delivery, completion and failure. A question and its answer share an ID. Observation records the
Leader's answer without assuming who provided it.

The recorder serializes appends off the scheduling path and drains on normal
shutdown. A write failure disables that recorder and logs a diagnostic.
Abrupt termination can lose pending writes. A reader ignores an incomplete
final line until it is terminated. The event file cannot resume a Playbook.

```sh
teamwork sessions
teamwork stats <thread-id>
teamwork tail <thread-id>
teamwork view <thread-id>
```

`stats` reports one summary per activation. The `roster` includes
`lastActiveAt`, `lastProgressAt`, `latestProgress` and `lastHeartbeatAt`
when recorded. The `goals` array reflects goal events in that activation. Use Current for the full set of open goals. The `loops` array
lists unresolved pauses. `tail` prints complete JSON records
from the beginning and follows new appends until interrupted.
