# Inspecting a Playbook

[Install the CLI](../README.md#install-the-cli) and run `teamwork view` to open
the Inspector in your default browser. If the browser fails to launch, open
the printed URL on the same machine. Use `teamwork inspect` to skip browser launch.

The server binds to IPv4 loopback on a random
port, checks the Host and requires a random path. Treat the URL as private.
Stop it with Ctrl+C. The page polls the session catalog every two seconds
while visible and reloads changed Boards and recordings. Use Auto-refresh to pause.

## Main Sessions

The Inspector lists one row per Main Session, most recent first. Search by
name or session ID, or filter by Playbook and update time. Playbook filters select
matching sessions. Row totals cover the whole session. A member joining two
Boards counts once on each. Board counts take precedence over recorded counts
for the same Playbook. The catalog omits human prompts, goal text and message bodies.

For Codex, the Inspector shows the current name above the session ID in the
list and detail view. It reads only the local name index at
`$CODEX_HOME/session_index.jsonl` (default `~/.codex/session_index.jsonl`).
Renames appear on refresh without changing activity order. Names stay in
memory and never enter Boards or observation logs. Other harnesses and
sessions without a readable name show the ID alone.

Select a session to open **Overview**, or go directly with
`teamwork view <session>`. **Overview**, **Graph** and **Timeline** cover all
activations in the session. Use the Playbook selector to narrow the view.
When several Playbooks are visible, member and topic labels include their
Playbook names. **Board** always shows one Playbook at a time.

The default harness is Codex. Pass `--harness dsh` to `view`, `inspect` or
`board` for DSH. Sessions with only a Board or only an event journal also
appear. Missing data is marked in the relevant view.

## Reading the Board

The Board shows three zones even when observation is off.

- **Members** shows local addresses, global identities, phases and activity
  times. A queued member may still be waiting to join. During a turn,
  the batch shows whether the member has received the work. Select a member to see their operations in Timeline. The Leader
  keeps the address `main` and identity `<playbook>/leader/main` while
  covering another role.
- **Goals** lists open goals in creation order. Completed goals remain
  visible in Timeline.
- **Messages** opens at the latest 20 posts with the newest at the bottom.
  Scroll up to load older posts. Incoming posts leave your place intact
  while you read older messages. Select **Jump to latest** to catch up or
  **Show more** to expand a long post.
  The arrow lists explicit receivers. Select **#topic** to filter the current
  results by topic. **Reply to** jumps to the original when it is loaded.
  Select **•••** next to the timestamp for Copy, Timeline, the message kind,
  sender role, task and full IDs.
  Filter by sender, role
  at publication, kind or message topic, or search the full messages. For example,
  `main` as sender and `developer` as role show when the Leader covered
  Developer. Filters leave Members and Goals unchanged.
  Copy one post or use **Export messages (.md)** to download all matches,
  including posts outside the loaded pages. HTML and external media stay
  inert. Select **Timeline** on a message to see operations that reference
  its ID.

## Export a Board

```sh
teamwork board
teamwork board <session> --playbook patch-review > current.md
teamwork board <session> --playbook patch-review --kind progress --sender developer@api
teamwork board <session> --playbook patch-review --sender main --role developer
teamwork board <session> --playbook patch-review --history --format json
teamwork board <session> --playbook patch-review --history --zone goals --action complete
teamwork board --harness dsh
```

Without a session, `board` lists update times, sessions and Playbook names.
When the session has several Boards, specify `--playbook`. The default
export is Current in Markdown. Use `--format json` for structured data
or `--history` for operations in append order. Use `--search` in either view.
In Current, `--sender` selects a local member address and `--role` selects
the role used to publish. Exports include every matching message in full.
In History, `--member` selects an actor by local address or global identity.
Treat exports as private.

## What a recording covers

The Codex Leader's MCP server writes
`~/.teamwork/sessions/codex/<thread-id>/events.jsonl`. A thread can host
several activations. Each `activationId` has its own bindings and loop history.
The `playbook.activated` event records the definition name in `playbook`.
A `playbook.closed` event marks the end of the run. The Inspector keeps batch timing and
pending work scoped to their originating activation. Reading a recording or Board never wakes a member.
DSH supports Boards without enabling the recorder.

- **Overview** shows batch counts, queued inputs and paused
  notification chains. Select a chain’s post or loop ID to review its origin
  or timeline. Other chains can keep running. Member models are requested
  settings. The native Codex child controls its effective model. A missing close event leaves
  liveness unknown, including after a crash. Expand a Playbook activation
  under **Observation coverage** to check which layer supplied each file.
  Older recordings may lack this information.
- **Graph** groups relationships by Playbook. Collaboration shows the causes of
  dispatched batches and optional hook events. Board graph links
  publishers, topics and participants. Dashed subscription lines come from
  the Playbook definition. A dispatched edge requires a recorded batch trigger.
  Select a node or expand a route for its events and posts.
- **Timeline** shows parallel activity and ordered events. Click a batch to
  filter the events. Queue time starts at the oldest included input. Pickup
  measures dispatch to the first native `playbook_next` delivery or ACP invocation.
  Work measures pickup to settlement. A reported result ends the batch and
  makes no claim about correctness or task completion.

## Reading the timeline

Timeline combines recorded events and Board operations in chronological order.
**Activity** and **Context usage** have independent time ranges. The event
list follows Activity. For example, select **15m** in Activity and keep
**All time** in Context usage to compare recent work with the full session.

In either panel, choose **From** and **To** in local time and select **Apply**
to fix the range. **15m**, **1h** and **6h** follow the latest observation
in the selected Playbook scope. **All time** resets only that panel. Changing
sessions or Playbooks resets both.

Filter by participant, zone or event type. To find completed goals, choose
**Goals** and `board.goal_completed`. Expand an entry to inspect the actor,
timestamp and details. Links to messages open their originating Board.
The CLI's `--history` option returns the underlying operations in append order.

**Context usage** shows only participants with samples in its range. Each
row shows the last sampled token count and, when available, its percentage of
the model window. Hover over a point for the exact numbers. Selecting a
participant isolates their traces. Main is shared across Playbooks. Replacing a
member's session starts a separate line. A drop alone does not prove compaction.

When a recorded Codex Timeline is open, the Inspector reads local rollout
files under `$CODEX_HOME/sessions` (default `~/.codex/sessions`) for the Main
Session and recorded Codex member bindings. It uses the latest call's
`last_token_usage.total_tokens` from each `token_count` event. Only timestamps,
counts and window sizes are retained in memory per session. No rollout text
is sent to the browser or copied to Teamwork storage. Missing samples leave
a gap. Other harnesses and Board-only sessions still show Activity.

**Activity** shows a lane for each participant with a visible event marker
or a batch that overlaps the displayed interval. Two assignments to
`developer@api` reuse one lane, while `developer@ui` has its own. Use
**Longest** to jump to the largest queue, pickup or work interval across
the selection. Parallel intervals can overlap. Adding them together would
overstate elapsed time.

Select a bar or choose a batch from **Focus batch** to zoom to its interval
and see concurrent work. The picker includes short batches that overlap at
the full scale. Zoom stays inside the Activity range and leaves
Context usage unchanged. **Show all** returns to the selected Activity range.
Batch durations describe the complete batch. An unfinished interval
ends at its own activation's last recorded event. Failure before pickup shows time waiting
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

## Delegation and temporary coverage

Overview groups delegation by Playbook and role across activations. It counts
one direct delivery or watch wakeup per recorded `member.queued` trigger,
including pending work. Heartbeat checks count separately. Two messages
for one member can share a batch. **Dispatch sources** counts batches separately. Board history
alone cannot show how many tasks entered a queue.

Expand Main coverage to see reasons and follow a switch to Timeline.
A non-Leader `main.cover` starts an interval. The next switch, including a
return to Leader, ends it. Without a switch, the interval ends at that
activation's last observation. This measures time in the role, including
idle time. A switch recorded by both Board and journal counts once.
Older switches can lack reasons.

`stats` reports journal data per activation. Its `delegation` object includes
`assignments`, `subscriptions`, `coverCount`, `coverMs`, a `byRole` breakdown
and individual `covers` with the recorded reason when available.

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
independently of the optional recording, including temporary coverage reasons. Observation settings and journal
redaction apply only to the recording. Keep secrets out of Board content.
Removing the event journal leaves Boards intact. Removing a session directory
also discards every Board saved under it.

The default recording includes coverage reasons, Board goals and messages,
member results and failures. Leader hooks also record human submissions.
It omits assembled model prompts, private
transcripts, command lines and child invitations. The writer masks known
credential fields, invitation strings, bearer tokens and common key/value
secrets in submitted text and coverage reasons. Free text can still
contain sensitive data. Only share recordings after checking them.

Set `TEAMWORK_OBSERVATION=metadata` in the **MCP server environment** to omit
human input text, coverage reasons, goals, message payloads and results, or `off` to disable the journal.
An environment variable in a parent shell must reach that server to take effect.
The CLI reads existing data in either case. Files are owner-only on creation.
There is no automatic expiry. To discard a recording, remove that thread's
`events.jsonl` file after its writer stops. This leaves native sessions intact.

## Event contract

Each line contains one [event](../core/src/observation/events.ts) with an ID,
UTC time, activation ID and type. The activation fingerprint covers loaded
instructions, authority, tools, subscriptions, Playbook limits and resolved role
configuration. It excludes referenced files that the loader has not read.

The activation event also records `files` in both full and metadata modes.
Each entry identifies the effective file by its relative `path`, `source`
(`project` or `user`) and zero-based `layer` in [priority order](architecture.md#playbook-layers).
These entries omit physical directories and file contents.

A `board.published` event records the creation time in `time` and the
publisher’s member ID in `role`. During coverage the event records `main`
in `role` and the covered role in `asRole`. The corresponding [Board
post](architecture.md#reading-messages) uses `sender` for the member ID
and `role` for the role used to publish. In full mode `input` holds the
message, including `input.content`. The event records `kind` (`message`,
`question`, `answer` or `progress`) and the optional routing `topic`.
A progress report with no receivers, topic or reply stays quiet.

When the Leader [releases an idle Codex child](sessions.md#releasing-an-idle-child),
`member.released` clears the matching session binding in the summary. The
member's history remains available across bindings.

A direct delivery or topic watch links a message ID to a queue ID.
`member.dispatched` records the queue IDs in a batch. New work arriving
during a turn stays queued for the next batch. The same batch ID follows
native delivery, completion and failure. Replies use `replyTo` to reference
the original message.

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
when recorded. The `goals` array reflects goal events in that activation. Use Board for the full set of open goals. The `loops` array
lists unresolved pauses. `tail` prints complete JSON records
from the beginning and follows new appends until interrupted.
