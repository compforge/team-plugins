# Working on Teamwork

Teamwork lets a user delegate a goal in the current conversation.
The current agent leads every team in the Main Session and handles follow-ups. Each
member has a Playbook/role/name identity and a Board-local address. Reuse its session when possible.
Members share selected work through a Board and can wake each other without
a Leader turn.

Keep ordinary work in the current thread. The first write opens a Board for that
harness, Main Session and Playbook name. Preserve Current and History across
activations. Never share messages, grants or wakeups across Boards. Codex runs members via App Server by default.

## Where changes belong

```text
core/src/
  loader/                 Discovery, roles, authority and message watches
  runtime/teamwork.ts     Main Session, BoardManager and qualified addressing
  runtime/index.ts        BoardBinding, local addresses and session references
  runtime/member.ts       Member metadata, spec and status
  runtime/manager.ts      Session member directory and per-team routing, capacity and heartbeat
  runtime/source.ts       Routed Board input and ordered member queue
  runtime/controller.ts   One member's delivery decisions, status and serial execution
  runtime/client.ts       Per-member Client interface and backend registry
  board/                  Roster, goals, message definitions and storage
  observation/            Event contract, session journals and batch summaries
plugins/
  codex/
    plugin/               Leader Skill, plugin manifest and MCP launch config
    src/server.ts         Main Sessions, waits and Leader tools
    src/client.ts         Codex member threads, turns and bound tools
    src/app-server.ts     Private stdio connection and request lifecycle
  dsh/src/                Cordis plugin, DSH sessions and external role selection
  acp/src/                Shared Leader routing, role harnesses and MCP tools
cli/src/                  Discovery, validation, session queries and HTTP server
cli/web/                  Read-only Inspector views
examples/patch-review/    Playbook policy, roles and a runnable example
scripts/distribution.mjs   Git packages and marketplace indexes
```

## Execution boundaries

- The [Playbook Spec](https://github.com/compforge/playbooks/blob/main/spec/agent-playbooks-spec.md)
  defines portable declarations. Put workflow decisions, such as who reviews
  a patch and what counts as evidence, in the Playbook. Keep the core independent
  of role names, delivery stages and harness SDKs.
- One Main Session owns peer BoardManager, MemberManager and ClientRegistry instances.
  Address roles as Playbook/role and members as Playbook/role/name. Route each
  post to one Board before resolving short addresses, capacity or watches.
  Each Controller reconciles one member's inbox. Hosts register client factories by qualified role. Each delegated
  member’s Controller lazily creates one Client and reuses it across batches.
  Backends manage sessions and tools. Await Teamwork.close() on host shutdown.
  Keep ordering, permissions and routing in core so both hosts behave consistently.
- Plugins and the CLI consume the public Core entry point. Keep the CLI
  independent of host SDKs. Listing and validating Playbooks leave sessions untouched.
- [Observation](docs/observation.md) follows the Leader thread across activations.
  Preserve queue and batch IDs. Optional human input stays in the active Leader
  journal, outside the Board. Keep trace writes independent of scheduling and
  credentials out of recorded events.
- Choose the Leader host and member backend separately. For a Codex member
  under DSH, start in `plugins/dsh/src/acp.ts` and `plugins/acp/src/`.
  Changes to how a Codex conversation leads belong in `plugins/codex/`.
- Resolve the acting member and role from the host binding. Scope work to
  the activation so late results cannot reach its successor. Board access governs collaboration only. Execution permissions stay with the harness.

## Verification

Use the [source setup](README.md#build-from-source) from the repository root.
Run `make lint` and `make test`. Exercise shared rules in the core tests and
session behavior in the relevant host tests. For ACP changes, check both hosts.
Use `pnpm smoke` for a headless DSH run and `pnpm smoke:git` for Git packaging.
The tests use scripted models and ACP peers. Check real adapter compatibility
separately when changing the protocol.

## References

- [Playbook execution](docs/architecture.md) explains how work moves, who wakes
  and how the Leader decides what remains.
- [Session bindings](docs/sessions.md) explains how to integrate a host or
  member backend and preserve identity across turns.
- [Distribution workflow](.github/workflows/dsh.yml) builds the published
  branches. Change source and the relevant plugin version for a release.
