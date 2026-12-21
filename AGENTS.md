# Working on Teamwork

Teamwork lets a user delegate a goal to a Team in the conversation they already
have open. The current agent becomes the Leader and handles follow-ups. Each
member works in its own session. Members share selected work through a Board
and can wake each other without a Leader turn.

Keep ordinary work in the current thread. Activation creates a Board shared
by roles in that conversation. Two threads in the same project must never
share messages or wakeups. Codex uses native subagents by default.

## Where changes belong

```text
examples/patch-review/     Team policy, roles and a runnable example
packages/
  core/src/
    loader.ts              Discovery, roles, authority and writer schemas
    guidance.ts            Instructions shared across harnesses
    runtime.ts             TeamRun, member queues, questions and Leader notices
    board.ts               Shared history, scoped writes and exact subscriptions
  dsh/src/                 Cordis plugin, DSH sessions and external role selection
  codex/
    plugin/                Leader Skill, plugin manifest and MCP launch config
    src/server.ts          Thread bindings, activation and Leader tools
    src/native.ts          Child invitations, role bindings and inbox delivery
  acp/src/                 Host profiles, persistent external sessions and MCP tools
scripts/distribution.mjs   Git packages and marketplace indexes
```

## Execution boundaries

- The [Team Spec](https://github.com/compforge/teams/blob/main/spec/agent-teams-spec.md)
  defines portable declarations. Put workflow decisions, such as who reviews
  a patch and what counts as evidence, in the Team. Keep the core independent
  of role names, delivery stages and harness SDKs.
- Activation binds one validated Team and shared goal to a live conversation.
  `TeamRun` queues assignments, Board notifications and answers by role.
  The host runs each batch to completion in that role's session. Keep ordering,
  permissions and routing in core so both hosts behave consistently.
- Choose the Leader host and member backend separately. For a Codex member
  under DSH, start in `packages/dsh/src/codex.ts` and `packages/acp/src/`.
  Changes to how a Codex conversation leads belong in `packages/codex/`.
- Derive the acting role from the host session or connection. Scope work to
  the activation so late results cannot reach its successor. Role write tools
  govern collaboration only. Execution permissions stay with the harness.

## Verification

Use the [source setup](README.md#build-from-source) from the repository root.
Run `make lint` and `make test`. Exercise shared rules in the core tests and
session behavior in the relevant host tests. For ACP changes, check both hosts.
Use `pnpm smoke` for a headless DSH run and `pnpm smoke:git` for Git packaging.
The tests use scripted models and ACP peers. Check real adapter compatibility
separately when changing the protocol.

## References

- [Team execution](docs/architecture.md) explains how work moves, who wakes
  and how the Leader decides what remains.
- [Session bindings](docs/sessions.md) explains how to integrate a host or
  member backend and preserve identity across turns.
- [Distribution workflow](.github/workflows/dsh.yml) builds the published
  branches. Change source and the relevant plugin version for a release.
