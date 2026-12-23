[English](README.md) · [简体中文](README.zh-CN.md)

# Teamwork

> Delegate a goal, not a sequence of prompts.

Teamwork brings [Playbooks](https://github.com/compforge/playbooks) to Codex and
DeepSeek Harness (DSH). A Playbook describes how to carry a kind of work
through to completion. The agent you talk to stays responsible for the result.
When a defined role fits and delegation is available, the Leader coordinates
and delegates even simple edits. If no role fits or delegation is unavailable,
the Leader handles the work directly within its permissions.

Members publish selected work to a shared Board. Teamwork reuses their sessions when possible.
The current session joins as the Main Member (`main`). Only Main holds the implicit Leader role.
Members work independently toward one outcome. Everyone can read the Board.
Direct receivers and exact topic watchers, including the Leader, get the
full message. Use `read_messages` when context is missing. A direct update
with a matching `task` can reach a [running member](docs/architecture.md#dispatch).
Other work waits for the next batch. After sharing results, each member
can return to idle while others continue. [Heartbeat](docs/architecture.md#heartbeat)
reminds active members to report progress and the Leader to review it.
[Loop Guard](docs/architecture.md#loop-guard) stops a repeating wakeup and
alerts the Leader. The post stays readable and unrelated work continues.

One conversation can lead several teams. Use `playbook_list` for discovery.
The Leader can inspect roles with `read_members` before sending work. The first
`write_goal` or `post_message` opens that team's Board. Members use
`read_goals`, `read_members`, `read_messages` and `post_message`. Only the
Leader writes goals. Codex adds two private
bridges, `codex_inbox` for a child and `codex_wait` for its Leader.

The [Playbook Spec](https://github.com/compforge/playbooks) defines the portable format.
Teamwork requires `spec: "0.4"` and implements the
[Board contract](https://github.com/compforge/playbooks/blob/main/spec/agent-playbooks-spec.md#board). [See the example](examples/patch-review/PLAYBOOK.md) ·
[Read the architecture](docs/architecture.md)

## Choose a Playbook

Copy the entire
[shipyard directory](https://github.com/compforge/playbooks/tree/main/playbooks/shipyard)
to `.agents/playbooks/shipyard` in a trusted project. Open a conversation there and
ask “Use shipyard to fix the CSV date filter and verify the change.”

To reuse Shipyard across projects, keep the full directory in
`~/.agents/playbooks/shipyard`. A project can supply just
`.agents/playbooks/shipyard/roles/steward/config.json` to replace that file.
Include every setting you want to keep. Teamwork replaces whole files,
including JSON, and takes missing files from lower layers.

Each name appears once. Teamwork checks `.agents/playbooks/<name>` from
the working directory up to the nearest Git root, closest first, then checks
your home directory. Outside Git, only the working directory and home apply.
Only use trusted Playbooks in trusted workspaces. [Project files](docs/architecture.md#playbook-layers)
can change instructions, watches and authority even when `PLAYBOOK.md` comes from home.

Each Playbook has its own Board in the Main Session. The Leader can post to
`patch-review/developer/api` while another team works. A single message
belongs to one Board. Use `playbook` for topic-only posts and message reads.
The Leader sees all teams with `read_members()` and `read_goals()` and can
filter either by `playbook`. Members see only their own Board.

## Configure a role

The Leader is the main member. Each member advances the same work in its own
session. On follow-up or restart, Teamwork [tries to resume](docs/sessions.md#reopening-a-board)
that member's session when the harness supports it.

Any member can post to a role with `receivers: ["developer"]`. Teamwork routes
the message to the task owner or the first developer, starting one if needed
and capacity allows. Only the Leader can add named members.
The Leader reuses a suitable member by name and queues follow-ups if busy. Independent tasks can go to separate members. For example, use
`researcher@acme` and `researcher@contoso` to analyze two annual reports.
Set `{"maxMembers":10}` in `config.json` beside `PLAYBOOK.md` to allow ten
members across all roles per Board, excluding the Leader. A separate
`{"maxMembers":1}` in `roles/researcher/config.json` allows one researcher
within that total. Omit either limit to leave that scope uncapped. Zero
disables members in that scope. Queue work for a suitable busy member.
Main explains any constraint that prevents delegation. Human approvals and independent
checks still apply.

Use `maxGoals` in the Playbook configuration to limit open goals. The default
is five, including the initial goal. At capacity the Leader must finish
an existing goal before adding another.

Set `{"model":"fast-model"}` in `roles/steward/config.json`, replacing the
example with an available model ID. Use `harness` to select the member harness.
Members of one role share these settings and keep separate sessions.
By default they inherit Main's harness and model. Switching harnesses
without specifying a model uses the selected harness's default model.

Override the model or harness for a role such as `shipyard/steward` in
`~/.teamwork/config.json`. See [role harnesses](docs/sessions.md#role-harnesses)
for example commands. Only the host supplies commands. Members use `post_message`
and `read_messages` to [share messages on the Board](docs/sessions.md#board-messages).
Use `read_members` to find responsibilities, watched topics and capacity in
`roles`. Look up addresses and current activity in `members`.
Native Codex relies on the Leader to pass the invitation's model to spawn.
MCP cannot independently confirm the model used.

## Codex plugin

Use Codex CLI with plugins and native subagents (tested with 0.179.0).
Put Node.js 24 on the plugin's PATH and install the published plugin.

```sh
codex plugin marketplace add compforge/teamwork
codex plugin add teamwork@teamwork
```

Keep using Codex normally. Try “List my Playbooks”, then “Use shipyard to fix
the CSV filter and verify it.” The current conversation becomes the Leader.
It starts native Codex subagents on demand and shares a Board with them. A second
conversation in the same project gets its own Board. Use trusted Playbooks.

The Leader [waits for required work](docs/architecture.md#codex-leader) in
calls of up to 45 seconds. Members end their turn when their own queue drains.
Codex can reclaim idle children automatically. Optional work can continue in the background.
After a turn ends, new input lets the Leader collect buffered notices.

For local development, run `pnpm install --frozen-lockfile` and `pnpm build`,
then replace the first command with `codex plugin marketplace add "$PWD/dist/codex"`.

## Install the CLI

Run `make install` from the repository root with Node.js 24 and pnpm 10.
It installs the CLI and embedded Inspector as one executable in
`~/.local/bin/teamwork`. Add that directory to `PATH` if needed, or choose
a different location with `make install PREFIX=/your/prefix`.
Repeat the command to update. Only Node.js is needed at runtime.

```sh
teamwork --help
teamwork list
teamwork sessions
teamwork view
```

## Inspect Codex teamwork

With the Codex plugin running, use a Playbook. Run `teamwork view` from
any directory to open the Inspector in your default browser. Press Ctrl+C
to stop the server. Use `teamwork inspect` to serve it without opening a browser.

Select a **Main Session** or run `teamwork view <thread-id>` to open
**Overview**. Expand an activation under **Observation coverage** to see
which layer supplied each file. Explore relationships in **Graph** and follow events and
Board operations in **Timeline**. These views span activations and support
filtering by Playbook. In **Board**, keep **All Playbooks** selected to
see each team's members and open goals above one chronological message feed.
Select a Playbook badge to focus on that team. The [conversation](docs/observation.md#reading-the-board)
opens at the latest messages. Scroll up for older posts or filter by sender,
role, kind or message topic. Export all matches as Markdown. For example, filter by
sender `developer@api` for one member or role `developer` for all developers.
The same member identity, `shipyard/developer/api`, can participate in two
conversations with separate histories.

```sh
teamwork board
teamwork board <thread-id> --playbook shipyard --role developer
teamwork board <thread-id> --playbook shipyard --history
```

Teamwork stores the full [Board](docs/architecture.md#board-contract) locally
even when optional observation is set to `metadata` or `off`. Only share
content that all members of this Board may read. Older recordings remain
separate and do not populate Boards.

To include native Leader coordination, review the two optional Teamwork
hooks in `/hooks`. With these hooks enabled, the default recording includes
your messages to the Leader while the Playbook is active, even between tasks.
Click **Human inputs** in Overview to read them in Timeline. They stay in
the local recording and are never posted automatically to the Board.
Use `TEAMWORK_OBSERVATION=metadata` to keep counts without message text.

The plugin records shared goals, messages and results locally by default.
See [observation](docs/observation.md) for metadata-only mode, disabling
recording and reading the same data from the command line.

## DSH plugin

For DSH `0.3.0-rc.4`, choose one installation method.

- **Plugins → Add plugin**. Paste `https://github.com/compforge/teamwork.git#dist-dsh` to install the latest prebuilt bundle.
- **Plugins → Discover**. Enable **Custom plugin indexes** under **Experimental plugins**, then choose **Add index source** and paste `https://compforge.github.io/teamwork/index.json`. Select **Teamwork** to install a compatible version pinned to a Git commit. Use this path for updates.

The plugin is `@compforge/dsh-teamwork`. DSH fetches its runtime dependencies
from the configured registry.

## Build from source

Use Node.js `^24.22.3 || >=26.13.1`, pnpm 10 and DSH `0.3.0-rc.4`.
Run the following from this checkout. The tests and CLI smoke test use
scripted responses and require no model credentials.

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm smoke
pnpm smoke:git
```

The [CLI](cli/src/index.ts) uses the same [Core](core/src/index.ts) loader as
the [plugins](plugins/). From the working directory you plan to use, run
`teamwork list` to see layers in priority order and `teamwork validate --name shipyard`
to check the effective Playbook. To check a standalone directory in this
checkout after building, pass its path.

```sh
pnpm teamwork list
pnpm teamwork validate ./examples/patch-review
```

Listing reads the catalog. Validation also checks role definitions, configuration
and watches. Invalid Playbooks produce a nonzero exit code.

`pnpm smoke:git` tests the prebuilt package in a temporary Git repository.
The [distribution workflow](.github/workflows/dsh.yml) runs this check on pull
requests. For DSH releases, increase `version` in `plugins/dsh/package.json`.
On `main`, the workflow publishes the bundle to `dist-dsh` and its index to
`gh-pages` together, then deploys the index via GitHub Pages (Actions source).
The [Codex marketplace](.agents/plugins/marketplace.json) on `main` points to
the prebuilt plugin on `dist-codex`. Bump `version` in
`plugins/codex/plugin/.codex-plugin/plugin.json` to publish a new build.
Each plugin keeps its published commit until its version increases.

For interactive use, pick a **new** profile name. The template command resets
an existing profile with that name. To add Teamwork to a profile you already
use, skip the template command and change the name in the remaining commands.

```sh
dsh --profile teamwork --from-default-profile web --dump-config > /dev/null
dsh plugin --profile teamwork add ./plugins/dsh
mkdir -p .agents/playbooks
cp -R examples/patch-review .agents/playbooks/
dsh teamwork
```

Open a conversation in the directory with `.agents/playbooks`. Use a trusted
project and configure the usual DSH model credentials for live work. To run
the Playbook in another project, copy the example there and start DSH there.
The plugin links to this checkout. Run `pnpm build` and restart DSH after edits.

> Use patch-review to fix the CSV date filter. Keep existing date formats
> working. Ask me if the time zone is ambiguous. Show me the final diff
> and the evidence for the latest revision.

The developer publishes `changes.ready`. The reviewer reads the patch and
publishes `reviews.changes_requested` or `reviews.approved`. A revision request
wakes the same developer. When work settles the Leader checks the
result. Members can resume independently when new work arrives.

## Run Shipyard architects and developers in Codex

Install and authenticate a compatible adapter such as
`@agentclientprotocol/codex-acp`. Put the following in
`~/.teamwork/config.json` using your executable path.

```json
{
  "harnesses": {"codex": ["/opt/agents/bin/codex-acp"]},
  "roles": {
    "shipyard/architect": {"harness": "codex"},
    "shipyard/developer": {"harness": "codex"}
  }
}
```

On the next Board open, DSH starts these roles through the adapter. Codex
uses its native subagents for the same roles. Other roles keep their defaults.
The adapter receives the assignment, shared goal and requested Board content.
It uses the local account environment, including HOME and CODEX_HOME.
Teamwork never reads the login files. The external adapter runs with its own
sandbox and credentials. ACP permission requests are denied in this version.
If the adapter needs extra permission, work may stop. Test with a disposable
checkout first.

## Scope

- Each Main Session can lead multiple Playbooks concurrently. Codex, DSH and ACP support
  [several members in one role](docs/architecture.md#from-an-inbox-to-a-turn).
  Each backend [resumes a compatible session or starts a new one](docs/sessions.md#recovering-one-member).
  Failed batches are never replayed. If execution might still be active,
  Teamwork blocks that member and alerts the Leader.
- Host shutdown releases all live bindings. Saved Boards survive.
  On reentry, Teamwork tries each member's saved session when new work arrives.
  Each member needs a new binding. Pending work is never replayed.
- The example is a collaboration recipe. Review quality and delivery decisions
  depend on the agents. Neither installation nor activation grants approval
  to push, merge or deploy.
- See [runtime behavior and limits](docs/architecture.md) for the
  Board permissions, scheduling rules, and test coverage.
