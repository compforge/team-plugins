# Inspecting a Team

[Install the CLI](../README.md#install-the-cli) and run `teamwork view` to open
the Inspector in your default browser. If the browser fails to launch, open
the printed URL on the same machine. Use `teamwork inspect` to skip browser launch.

The server binds to IPv4 loopback on a random
port, checks the Host and requires a random path. Treat the URL as private.
Stop it with Ctrl+C. The page polls the session catalog every two seconds
while visible and reloads changed recordings. Use Auto-refresh to pause.

## Find a Team

The Inspector starts at **All teams**. Filter by Team name, Codex session,
recorded status and time of the last event. The counters use this selection.
Each row is a distinct activation. **Members** counts entries in its Board
roster. **Declared roles** counts the role definitions in the Team.
Two developers working in parallel count as two members sharing one role.
Both counts exclude the Leader. Select a row to
open its details, or the post count to go straight to its Board. Use
**Activations** to return to the list. Starting with `view <thread-id>`
opens the most recently updated activation of that session.

## Reading the Board

Open **Board** inside an activation to see all three zones.

- **Members** shows each member's ID, role and last recorded state. The first
  session binding or batch receipt marks when a member joined. **Last wake**
  shows the latest batch receipt. A dash means no receipt was recorded.
  Select a member ID to see its events in the timeline.
- **Goals** shows open goals with their creation times. In metadata mode
  only the time is retained. Each addition records the shared text once
  in full mode. Completion records the entry’s zero-based position among
  open goals at that moment. Replay preserves the order of remaining entries.
- **Messages** shows accepted posts in time order. Filter by publisher or
  topic, search any recorded field, copy a post or export visible messages as
  Markdown. The filters and export apply only to messages. Feed renders local
  Markdown formatting including lists, tables and code. HTML and external
  media stay inert. Missing payloads are marked _Content omitted_.
  Inspect shows full IDs, notified roles, readers and triggered batches.
  Select a source or a triggered batch to open its timeline. A list or search
  that returned a post counts as access. Resolving feedback or getting human
  approval requires separate evidence.

From the activation list, **Board** combines only messages across the
selection. Each message names its Team, session and activation.

## What a recording covers

The Codex Leader's MCP server writes
`~/.teamwork/sessions/codex/<thread-id>/events.jsonl`. A thread can host
several activations. Each `activationId` has its own Board, bindings and budget.
Selecting an older activation only reads the recording. No member is woken.
Only activations started with a recording-capable plugin are visible. DSH
does not enable the recorder in this release.

- **Overview** shows observed batch counts, queued inputs, questions and
  remaining dispatch budget. Member models are requested settings. The native
  Codex child controls its effective model. A missing close event leaves
  liveness unknown, including after a crash.
- **Graph** is scoped to one activation. Collaboration shows the causes of
  dispatched batches, questions and optional hook events. Board graph links
  publishers, topics and participants. Dashed subscription lines come from
  the Team definition. A dispatched edge requires a recorded batch trigger.
  Select a node or expand a route for its events and posts.
- **Timeline** shows parallel activity and ordered events. Click a batch to
  filter the feed. Queue time starts at the oldest included input. Pickup
  measures dispatch to the first native `team_next` delivery or ACP invocation.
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

A progress marker records a member signal without its private conversation.
Select a fault or recovery marker to see both events linked by the same fault
ID when available. Recovery releases the member's queue. Look for a subsequent
binding and receipt to confirm a replacement accepted work. The failed batch
keeps its own outcome.

## Leader coordination

To enable the optional Codex hooks, review the two Teamwork commands in
`/hooks` and trust them if appropriate. The Team can run without them.
Overview and `stats` show coordination counts when at least one signal was
recorded. Timeline shows the individual events.

- `leader.action` counts native message, follow-up and interrupt calls to a
  joined member. The Leader must use the child thread ID or the invitation's
  suggested task name. The event identifies the target role and its current
  batch, if any. It does not establish delivery or completion.
- `user.input` marks a prompt submission in the Leader thread while a batch
  is running, work is queued or a question is open. A prompt can be unrelated.
  These counts cannot establish human approval or the cause of an intervention.

Codex supplies hook input on stdin. The command sends only an action and
temporary target or an input marker over a local Unix socket. Only the live
Leader writes events to its existing journal. Hook events omit prompt text,
messages, raw targets, tool arguments, results and paths. The plugin never
reads the Codex transcript. Missing trust, unsupported tool names, unknown
targets or unavailable sockets can leave gaps. There is no backfill.

## Local data

The default recording includes Board goals and messages, member results, failures
and questions and answers. It omits raw assignments, model prompts, private
transcripts, command lines and child invitations. The writer masks known
credential fields, invitation strings and bearer tokens. Free text can still
contain sensitive data. Only share recordings after checking them.

Set `TEAMWORK_OBSERVATION=metadata` in the **MCP server environment** to omit
goal text, message payloads, results and question text, or `off` to disable writing.
An environment variable in a parent shell must reach that server to take effect.
The CLI reads existing data in either case. Files are owner-only on creation.
There is no automatic expiry. To discard a recording, remove that thread's
recording directory after its writer stops. This leaves native sessions intact.

## Event contract

Each line contains one [event](../core/src/observation/events.ts) with an ID,
UTC time, activation ID and type. The activation fingerprint covers loaded
instructions, authority, tools, subscriptions, the Team limit and resolved role configuration.
Messages written during temporary coverage record `leader` as author and
`asRole` as the role used to publish.
The fingerprint excludes referenced files that the loader has not read.

A subscription ties a post ID to a queue ID. A dispatch records every queue ID
in its batch. A mixed batch contributes once to dispatch counts and once per
trigger to the graph. The same batch ID follows native delivery, completion
and failure. A question and its answer share an ID. Observation records the
Leader's answer without assuming who provided it.

The recorder serializes appends off the scheduling path and drains on normal
shutdown. A write failure disables that recorder and logs a diagnostic.
Abrupt termination can lose pending writes. A reader ignores an incomplete
final line until it is terminated. The event file cannot resume a Team.

```sh
teamwork sessions
teamwork stats <thread-id>
teamwork board <thread-id> > board.md
teamwork board <thread-id> --activation <activation-id> --format json
teamwork tail <thread-id>
teamwork view <thread-id>
```

`board` exports messages as Markdown by default. Without `--activation`, it
includes all activations in the session. Pass the full activation ID from
`stats` to select one. JSON includes readers and triggered batches matched
within the originating activation. Treat exports as private.

`stats` reports one summary per activation, including `roster` and open
`goals` when recorded. `tail` prints complete JSON records
from the beginning and follows new appends until interrupted.
