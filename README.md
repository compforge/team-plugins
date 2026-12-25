[English](README.md) · [简体中文](README.zh-CN.md)

# Teamwork

Give a team of agents a goal in Codex or DeepSeek Harness (DSH). Keep talking to the agent in your current conversation. As the team's Leader, it clarifies the goal, delegates work, resolves disagreements and checks the result.

A [Playbook](https://github.com/compforge/playbooks) describes each role's responsibilities and the changes it watches. You can choose a model for each role. Members work in separate sessions, so independent tasks can run in parallel. The team shares goals, progress and results on a Board. Teamwork routes posts by recipient and topic so the Leader and other members can step in when needed.

## How it works

The bundled [patch-review](examples/patch-review/PLAYBOOK.md) Playbook pairs a developer with an independent reviewer. Ask for a date filter fix. The Leader assigns it once, and the two members handle the review cycle directly.

![The Leader requests a fix. The reviewer asks for changes to A and approves B. The Leader checks the evidence.](docs/teamwork.svg)

When the developer posts `changes.ready`, the reviewer watching that topic can start. A `reviews.changes_requested` post brings the developer back. The Leader subscribes to `reviews.approved`. When the approval arrives, the Leader checks that the tests and the approval both cover revision B. If A passes review, the team can skip the second round.

## Quick start

Choose one host. This guide describes `main`. The marketplace and distribution branches serve published releases, which can lag behind the source. To try the latest implementation, [build from source](#build-from-source).

### Codex

Sign in to a Codex CLI with plugin and App Server dynamic tool support (tested with 0.180.0). Make Node.js 24 and `codex` available on the plugin's PATH.

**First install** from the GitHub repository `compforge/teamwork`.

```sh
codex plugin marketplace add compforge/teamwork
codex plugin add teamwork@teamwork
```

**Upgrade** using the registered marketplace name `teamwork`. The first command refreshes the Git marketplace and installed plugin. Check the installed version in the `VERSION` column.

```sh
codex plugin marketplace upgrade teamwork
codex plugin list -m teamwork
```

Restart Codex after installing or upgrading. If you see `not configured as a Git marketplace`, run `codex plugin marketplace list` to check the name and source. [Local builds](#build-from-source) use a separate update procedure.

Members use Codex App Server by default with the local CLI login and sandbox settings. New and resumed threads use the selected [Harness](docs/harness.md#codex-app-server) approval policy and reviewer. Codex can review requests automatically. Members decline interactive requests sent to them and support only read-only and workspace-write sandboxes. Check workspace permissions first.

### DeepSeek Harness

Install `@compforge/dsh-teamwork` in DSH `0.3.0-rc.4`. Members use DSH child agents by default.

- Under **Plugins → Add plugin**, paste `https://github.com/compforge/teamwork.git#dist-dsh`.
- For indexed updates, enable **Custom plugin indexes** under **Experimental plugins**. Under **Plugins → Discover → Add index source**, enter `https://compforge.github.io/teamwork/index.json` and choose a compatible version. Each version pins a Git commit.

### Install a Playbook

Choose a trusted project without an existing `patch-review` installation. From this repository, replace the path and copy the whole directory.

```sh
project=/path/to/project
mkdir -p "$project/.agents/playbooks"
cp -R examples/patch-review "$project/.agents/playbooks/"
```

For a team you can reuse across projects, copy the full [Shipyard](https://github.com/compforge/playbooks/tree/main/playbooks/shipyard) directory to `~/.agents/playbooks/shipyard`. Teamwork supports [Playbook Spec 0.4](https://github.com/compforge/playbooks/blob/main/spec/agent-playbooks-spec.md). Use trusted Playbooks. [Project files](docs/board.md#定义与作用域) can override roles and authority rules from your home directory.

### Try a review

Start a new conversation in the target project and ask “Which Playbooks are available?” Once `patch-review` appears, adapt this request to a real issue in your project.

> Use patch-review to fix CSV date filtering. Preserve existing formats. Ask me if the time zone is unclear. Show the final diff, test results and independent review for the same revision.

## Working with teams

- **Delegation.** The Leader delegates when a role fits and capacity allows. Otherwise it explains the constraint and covers work within its permissions. Independent checks and human approvals still apply.
- **Multiple teams.** One Main Session can lead several Playbooks. Each has its own Board. The Leader can inspect roles, members and goals across teams. Other members see only their own Board. Everyone on that Board can read direct messages.
- **Waiting.** The Leader can continue independent work, then call `wait_updates` for progress across teams. Codex waits within the current turn and needs new input after it ends. DSH can wake the Leader directly. An idle team still needs its results checked.
- **Resolving disagreements.** If two members keep exchanging messages on one task, the Leader gets a [loop advisory](docs/board.md#loopcontroller) with the relevant post IDs. Delivery continues. If a decision is needed, the Leader sends one message on the same task directly to both members.
- **Continuing work.** Resume the same conversation and ask the Leader to check the previous changes before continuing. Goals and messages survive a restart. New work triggers best-effort member session recovery. Queues are never replayed. Check files and external effects when execution is uncertain.

## Configure members

Several members can share a role's settings while keeping separate sessions. To select different models for development and review, override the roles in `~/.teamwork/config.json`. Replace the example names with available model IDs.

```json
{
  "roles": {
    "patch-review/developer": { "models": ["coding-model", "general-model"] },
    "patch-review/reviewer": { "models": ["review-model"] }
  }
}
```

Replace the old `"model": "id"` with `"models": ["id"]`. The override replaces the role's entire list. Each member starts with the first available model in order and prefers its last successful choice on reconnect. If none is available, the member reports the blocker to the Leader. Omit `models` to inherit the role's list or the harness default.

A role can reference `codex`, `dsh`, `claude`, `gemini` or `opencode` by name without a `harnesses` list. Cross-harness work needs a locally installed ACP adapter. See [role configuration](docs/harness.md#角色配置) to add a second Codex home or migrate an existing command map to the new array format.

Set `{"maxMembers": 4}` in the Playbook's `config.json` to limit the team and `{"maxMembers": 2}` in `roles/developer/config.json` to limit developers. Idle members count toward capacity. The Leader is exempt. Omit a limit to leave that scope uncapped or set zero to disable delegation in that scope.

## Inspect teamwork

The CLI and Inspector are optional. From this repository, run `make install` with Node.js 24 and pnpm 10. Add `~/.local/bin` to PATH or specify `PREFIX=/your/prefix` at installation.

```sh
cd "$project"
teamwork list
teamwork validate --name patch-review
teamwork sessions
teamwork view
```

Choose a Main Session in the Inspector. Read shared messages in **Board**, follow handoffs in **Graph** and trace system reminders and delivery delays in **Timeline**. For DSH use `teamwork view --harness dsh`.

The local Board stores shared content in full even with observation disabled. The optional Codex hook can record your own messages to the Leader. Review [local data and privacy](docs/observation.md#本地数据与隐私) before sharing.

## Build from source

Use Node.js `^24.22.3 || >=26.13.1` and pnpm 10. From this checkout run the following.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm teamwork validate ./examples/patch-review
```

### Codex local marketplace

The local and Git sources both register as `teamwork`. When switching sources, remove the existing registration once with `codex plugin marketplace remove teamwork`. To use this checkout, run the following from its root.

```sh
codex plugin marketplace add "$PWD/dist/codex"
codex plugin add teamwork@teamwork
```

Local sources do not support `marketplace upgrade`. After changing the source code, run `pnpm build`, repeat `codex plugin add teamwork@teamwork` and restart Codex. To return to published releases, remove the local registration and repeat the [Git installation](#codex).

### DSH local plugin

Use `dsh plugin --profile <profile> add ./plugins/dsh` with an existing development profile. Rebuild and restart the host after changes.

## Further reading

The contributor guide and topic guides are in Chinese.

[Members and scheduling](docs/member.md) · [Board collaboration](docs/board.md) · [Harness integration](docs/harness.md) · [Observation](docs/observation.md) · [Contributor guide](AGENTS.md)
