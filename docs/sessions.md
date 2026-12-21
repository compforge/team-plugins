# Binding a Team to a harness

A user who delegates a goal in Codex keeps talking to the agent in that
thread. That agent is the Leader. The user can answer a question or clarify
the scope there without opening a member session. The Leader owns the members it
delegates to, even when one member wakes another through the Board.

Hosting that conversation and running a member are separate responsibilities.
For example, selecting Codex for a DSH developer leaves the user talking to
the DSH Leader.

| Leader conversation | Where TeamRun lives | Where members run |
| --- | --- | --- |
| Codex thread | Local stdio MCP server started by the plugin | Native Codex subagents by default, optional ACP |
| DeepSeek Harness (DSH) root | In-process Cordis plugin | Native DSH children by default, Codex via ACP for selected roles |

## Codex conversation and subagents

The [Skill](../plugins/codex/plugin/skills/teamwork/SKILL.md) guides the
current agent through discovery, activation and [waiting](architecture.md#codex-leader).
The [MCP server](../plugins/codex/src/server.ts) binds each activation to
Codex's `_meta.threadId`. The project path selects the catalog. The thread
selects the live Team. Two threads in one checkout can lead the same Team
independently, even if they use the same plugin process.

### Joining the shared Board

Codex can start a separate stdio plugin process for every child. The
[native adapter](../plugins/codex/src/native.ts) creates a private local
socket for each activation so every role reaches the same TeamRun. The
Leader and members share reads and have separate write tools. A subscription changes
who receives work, while the child remains under its original Codex parent.

The Leader uses Codex's spawn tool with fresh context. It passes one
single-use invitation to each child. Invitations are bearer credentials
for a role. Keep them out of Board posts and other children's prompts.
`team_join` binds the child's thread and connection to that role and returns
its instructions. Subsequent Board calls derive the role from the binding.
This assumes trusted local processes sharing the same temporary directory.

### Keeping members available

Activation registers subscriptions without starting children. Assignments,
answers and Board notifications queue work by role. Native bindings list members with pending
work and members whose connections have failed. When a post reaches a new or idle role,
`team_wait` wakes the Leader even if the post arrived before the wait.
Only Codex can start or resume the child. The Leader keeps its handle and
acts once per invitation. The queued work stays in the member's inbox.

A child calls `team_next` for a batch, then reports its ID and result or
failure in the next call. One Codex turn can handle multiple batches.
A waiting call receives new work directly from TeamRun. A busy member's
inbox retains the next batch. A repeated report cannot settle another batch.

On a wait timeout the child checks the returned state. While work continues
it waits again. On idle it ends its Codex turn. To start another round, the
Leader resumes only the idle children listed in native bindings.
Exiting a Team revokes access and releases waiters. Closing native children
is a separate Codex operation the Leader performs on exit.

### Recovering one member

A native Codex member has 90 seconds after dispatch to receive the batch
through `team_next`. Joining alone leaves that deadline in place. After
receipt, 30 minutes without explicit progress stalls the member. During long
work, call `team_progress({batch})` with the current batch ID. It renews that
deadline without sending text or completing the batch. Repeated polls and
Board calls leave the deadline unchanged.

A missed pickup, stall or disconnect (even while idle) revokes the binding
and alerts the Leader. An active batch fails once. Later inputs remain
queued for that member while others continue. A reported task failure
alone leaves the connection usable.

1. Inspect `members[].fault` and the affected address in `team_status`.
   Stop the old Codex child if one started. Check files, Board posts and
   external side effects. The plugin cannot stop other tools or verify these
   checks. If uncertain, keep the member blocked.
2. The Leader calls `team_recover` with the full member address in `member`,
   the current fault's `id` in `faultId`, and both `childStopped` and
   `effectsChecked` set to true. Only this member's queue resumes. A fresh
   invitation appears when work is pending and budget remains.
3. Spawn a fresh child for that invitation. The old private context is lost.
   The Board and open questions survive. Supply any missing context and
   delegate only the remaining work. Failed batches are never replayed.

## The host contract

[TeamRun](../core/src/runtime/index.ts) sees a logical member and an inbox.
The host maps the pair of activation and member address to a session. This binding
lets a revision request or an answer continue work with private context
intact. A role name alone would mix unrelated conversations.

`Host.run` covers one batch through the end of the member turn. Returning
when a message is accepted would let the scheduler report idle or send the
next batch while the first turn is still running. A failed continuation must
surface to the Leader because replacing the session would lose its context.
`Host.notify` delivers a notice to the originating Leader using the host's
[turn model](architecture.md#when-the-leader-acts).

## Native DSH children

The [Cordis plugin](../plugins/dsh/src/index.ts) derives the project from
the root session and installs role-specific guidance and tools. The shared
host configuration selects external members by Team and role. For every remaining
member, activation requires a continuable spawn provider.

The [session adapter](../plugins/dsh/src/sessions.ts) reserves and binds a
child ID before spawning because DSH can assemble the first tool set during
spawn. It awaits the initial activation result. Follow-ups address the same
ID and wait for `subagent/end`.

A restored child can also send a settlement message directly to its parent.
The adapter filters these duplicates only for its own children. If a filtered
message starts an empty parent turn, the adapter waits for that turn to end
before steering the Leader. Otherwise the notice can remain parked.

## Member profiles

Both hosts resolve [profiles](../plugins/acp/src/profiles.ts) at activation.
Keep Team definitions in `.agents/teams/`. To upgrade from a previous release,
move `~/.agents/teamwork.json` to `~/.teamwork/config.json` before starting
a new Team. If both files exist, merge your settings into the new file.
For example, put this in `members/shipper/config.json` to select a named
adapter and request a model. The names here are illustrative.

```json
{"profile":"delivery","model":"fast-model"}
```

Each field in the host's `~/.teamwork/config.json` member override takes
precedence over the corresponding Team field. Omitted fields inherit the
Team choice, then the host default. An absent file or `{}` works.
Only configure trusted commands. Any trusted Team you activate can request
a named profile. A member file cannot provide a command or credentials.

```json
{
  "profiles": {
    "delivery": ["/opt/agents/stable/bin/codex-acp"],
    "preview": ["/opt/agents/preview/bin/codex-acp"]
  },
  "members": {
    "shipyard/architect": {"profile": "preview"},
    "shipyard/shipper": {"profile": "delivery", "model": "fast-model"},
    "shipyard/reviewer": {"profile": "native"}
  }
}
```

Each command array holds an executable followed by arguments. Separate
profiles can pin different versions or different compatible ACP adapters.
Check support for persistent sessions, MCP and the requested model. Use
`native` for the host's own subagents. Both hosts use native subagents when no profile is selected.

An unknown profile blocks activation. An adapter startup or model selection
failure is reported to the Leader when that role first runs. ACP selects the
model before prompting. Native DSH sets child agent options. Native Codex
returns the model with the invitation for the Leader's spawn call. The MCP
plugin cannot independently verify the model Codex actually used. Configuration
changes take effect on the next activation.

## External members over ACP

Both hosts use the [ACP session manager](../plugins/acp/src/index.ts).
The host chooses the trusted adapter command. The first batch establishes a
persistent session in the project directory and supplies role instructions.
Subsequent batches reuse that handle and require the same directory. Under
DSH, the [external provider](../plugins/dsh/src/acp.ts) registers each
turn with DSH so the parent can wait for it. The ACP session belongs to the
whole Team activation and survives disposal of an individual turn.

ACP carries turns to the external agent. A separate [MCP relay](../plugins/acp/src/mcp.ts)
lets that agent call `team_ask` and its permitted Board tools over a private
Unix socket. The host binds the connection to one role. DSH and dedicated ACP connections expose named
writers directly. Native Codex shares one static MCP catalog across threads.
Its role instructions list the available tools and input schemas. The
`team_call` bridge accepts a tool name and input. The bound role determines
the writer, author and topic on each call.

A failed connection setup leaves no session, so an explicit reassignment
can try again. Some adapters initialize MCP during the first turn. If a turn
finishes without that handshake, Teamwork reports failure even if the member
produced output. Check the workspace before retrying because the adapter may
already have edited files.

The adapter runs locally with the invoking account's environment and its own
sandbox. DSH shell restrictions do not transfer to it. Teamwork denies ACP
permission requests. Board access controls neither file access nor shell
execution. Use trusted Teams, workspaces and commands.

## Verification

- [Codex server tests](../plugins/codex/test/server.test.mjs) check thread
  isolation, invitations, questions, review rounds and disconnects across
  separate instances of the bundled MCP server.
- [DSH plugin tests](../plugins/dsh/test/plugin.test.mjs) exercise native
  continuation, answers, external sessions and setup failures with a scripted
  Agent Loop.

The tests drive MCP clients and scripted ACP peers. For changes to the
Codex lifecycle, also exercise spawn and resume in the CLI. Verify a
developer can ask a question, handle a revision request from a reviewer
and receive follow-up work after the Team goes idle.
