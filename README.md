[English](README.md) · [简体中文](README.zh-CN.md)

# Teamwork

> Teams define collaboration. Teamwork makes it happen.

Give a goal to one Leader in a Codex or DeepSeek Harness (DSH) conversation. The Leader
can start members, answer questions and check delivery. Members publish selected
work to a shared Board. Teamwork reuses their sessions when possible.
The current session joins as the Main Member (`main`) and normally acts as Leader.
A collaboration post can wake a subscriber directly. Progress reports are
visible to everyone without waking subscribers. [Heartbeat](docs/architecture.md#heartbeat)
prompts active members to share updates and the Leader to review outstanding work.
[Loop Guard](docs/architecture.md#loop-guard) lets the Leader inspect and resolve a
repeating subscription chain while unrelated work continues.

[Teams](https://github.com/compforge/teams) defines the portable format.
Teamwork follows draft 0.3 for local collaboration, including the
[Board contract](https://github.com/compforge/teams/blob/main/spec/agent-teams-spec.md#board). [See the example](examples/patch-review/TEAM.md) ·
[Read the architecture](docs/architecture.md)

## Choose a Team

Team definitions are separate. Copy the entire
[shipyard directory](https://github.com/compforge/teams/tree/main/teams/shipyard)
to `.agents/teams/shipyard` in a trusted project. Open a conversation there and
ask “Use shipyard to fix the CSV date filter and verify the change.”

## Configure a role

The Leader normally names one member per role and reuses that name for
follow-ups. Independent tasks can go to separate members. For example, use
`researcher@acme` and `researcher@contoso` to analyze two annual reports.
Set `{"maxMembers":10}` in `config.json` beside `TEAM.md` to allow ten
members across all roles per activation, excluding the Leader. A separate
`{"maxMembers":1}` in `roles/researcher/config.json` allows one researcher
within that total. Omit either limit to leave that scope uncapped. Zero
disables members in that scope. The Leader can [cover a role temporarily](docs/architecture.md#from-an-inbox-to-a-turn)
as work arises.

Use `maxGoals` in the Team configuration to limit open goals. The default
is five, including the initial goal. At capacity the Leader must finish
an existing goal before adding another.

Set `{"model":"fast-model"}` in `roles/steward/config.json`, replacing the
example with an available model ID. An optional `profile` selects a local
ACP adapter or `native`. Omit the file or use `{}` to inherit defaults.

Override the model or profile for a role such as `shipyard/steward` in
`~/.teamwork/config.json`. See [role profiles](docs/sessions.md#role-profiles)
for example commands and [upgrading to draft 0.3](docs/sessions.md#upgrading-to-draft-03)
for the directory and host settings changes. Only the host supplies commands.
Native Codex relies on the Leader to pass the invitation's model to spawn.
MCP cannot independently confirm the model used.

## Codex plugin

Use Codex CLI with plugins and native subagents (tested with 0.179.0).
Put Node.js 24 on the plugin's PATH and install the published plugin.

```sh
codex plugin marketplace add compforge/teamwork
codex plugin add teamwork@teamwork
```

Keep using Codex normally. Try “List my Teams”, then “Use shipyard to fix
the CSV filter and verify it.” The current conversation becomes the Leader.
It starts native Codex subagents on demand and shares a Board with them. A second
conversation in the same project gets its own Board. Use trusted Teams.

The Leader can leave optional work running. After a finished turn, new input
is needed to run the Leader and collect buffered notices with `team_wait` (zero seconds). See [how waiting works](docs/architecture.md#codex-leader).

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

With the Codex plugin running, activate a Team. Run `teamwork view` from
any directory to open the Inspector in your default browser. Press Ctrl+C
to stop the server. Use `teamwork inspect` to serve it without opening a browser.

Filter by Team, session, status or last activity. Select one activation and
open **Board** to see who joined (Members), what the Leader wants done next
(Goals) and the original posts (Messages). You can also browse messages
across activations. Use `teamwork board <thread-id>` to export a session's
messages as Markdown.

To include native Leader coordination, review the two optional Teamwork
hooks in `/hooks`. With these hooks enabled, the default recording includes
your messages to the Leader while the Team is active, even between tasks.
Click **Human inputs** in Overview to read them in Timeline. They stay in
the local recording and are never posted automatically to the Board.
Use `TEAMWORK_OBSERVATION=metadata` to keep counts without message text.

The plugin records shared goals, messages, questions and results locally by default.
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
the [plugins](plugins/). After building, list project and user Teams or check
a Team directory without starting a harness.

```sh
pnpm teamwork list
pnpm teamwork validate ./examples/patch-review
```

Listing reads the catalog. Validation also checks role definitions, tools
and subscriptions. Invalid Teams produce a nonzero exit code.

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
mkdir -p .agents/teams
cp -R examples/patch-review .agents/teams/
dsh teamwork
```

Open a conversation in the directory with `.agents/teams`. Use a trusted
project and configure the usual DSH model credentials for live work. To run
the Team in another project, copy the example there and start DSH there.
The plugin links to this checkout. Run `pnpm build` and restart DSH after edits.

> Use patch-review to fix the CSV date filter. Keep existing date formats
> working. Ask me if the time zone is ambiguous. Show me the final diff
> and the evidence for the latest revision.

The developer publishes `changes.ready`. The reviewer reads the patch and
publishes `reviews.changes_requested` or `reviews.approved`. A revision request
wakes the same developer. When work settles the Leader checks the
result. Ask to exit the Team to stop routing subsequent messages to it.

## Run a developer over ACP

Install and authenticate a compatible adapter such as
`@agentclientprotocol/codex-acp`. Put the following in
`~/.teamwork/config.json` using your executable path.

```json
{
  "profiles": {"coding": ["/opt/agents/bin/codex-acp"]},
  "roles": {"shipyard/developer": {"profile": "coding"}}
}
```

The next activation uses that adapter for Shipyard's developer under either
host. Members without a profile use native subagents. The adapter receives the
assignment, shared goal and requested Board content to that external agent.
It uses the local account environment, including HOME and CODEX_HOME.
Teamwork never reads the login files. The external adapter runs with its own
sandbox and credentials. ACP permission requests are denied in this version.
If the adapter needs extra permission, work may stop. Test with a disposable
checkout first.

## Scope

- Each live root session can lead one active Team. Codex, DSH and ACP support
  [several members in one role](docs/architecture.md#from-an-inbox-to-a-turn).
  Native Codex can [recover a single member](docs/sessions.md#recovering-one-member)
  without replacing the Board.
- The Board, bindings, questions and pending reminders live in memory. Exiting
  the Team, disposing the root or losing the plugin process ends the activation.
- The example is a collaboration recipe. Review quality and delivery decisions
  depend on the agents. Neither installation nor activation grants approval
  to push, merge or deploy.
- See [runtime behavior and limits](docs/architecture.md) for the
  Board permissions, scheduling rules, and test coverage.
