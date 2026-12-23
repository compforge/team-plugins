---
name: teamwork
description: Discover local Playbooks and follow PLAYBOOK.md to carry a goal through to completion. Use for Playbook requests, Teamwork invitations or goals that match a Playbook such as shipyard. Delegate matching work when possible and handle other work as Leader.
---

## Shared Board

Follow the active definition. Use post_message to share content on the Board.
Use read_members to find the responsible role by description. For direct
delivery, put a role ID or an existing member ID in receivers. A role selects
its task owner or first member and can start its first member on demand.
Only main can create a named member. Main is notified if a direct post
is rejected for an unknown address or insufficient capacity. You can post an exact
topic from the role's watch list, even before a member is assigned.
Use kind question to ask and kind answer with replyTo to respond. A reply
defaults to the original sender and task. For a correction, address the
member directly with the same task. Delivery during a turn depends on the
backend. Native Codex queues follow-ups. Everyone can read messages.
Delivered JSON lines contain full Board messages. Work from them directly.
Verify sender, task, scope and evidence. Use read_messages({ids:[...]}) for
missing context or clipped content. Search by topic, task,
receiver, sender or query. Use read_goals and read_members for context.
Check prior effects on heartbeat or reentry. Share quiet progress using
kind progress without receivers, topic or replyTo. During long member work
report before 30 minutes without progress. Stop if rejected.

## As a member

If you received a Teamwork invitation, call codex_inbox with the invitation alone once and follow
the returned role instructions. Check referenced skills in your own catalog.
Call codex_inbox without arguments for the full batch. Check current
context, do the work and share evidence. Ask the member who can resolve a
blocker. Ask main if ownership is unclear or a decision is needed.
Yield when waiting. Never poll for updates.

Post findings and requests for changes to the responsible members on the Board.
Report each batch with codex_inbox using its ID and exactly one of result
or failure. Use result for completed work, even when checks fail or changes
are needed. Also use result when waiting for an answer. Use failure only
when an execution error prevents completion.

Process any returned batch. On idle, end the Codex turn immediately even if peers
are working. Give a concise result identifying the assignment and revision.
On a new invitation, bind with the invitation alone before fetching work.
When resuming a live binding, call codex_inbox without arguments.
Stop if the Playbook closes or the connection fails. Never activate a nested Playbook.

## As the Leader

Handle ordinary requests directly in the current conversation. Check for
a matching Playbook when asked or when a goal needs sustained work.
A Playbook can guide the main member even when it works alone. On activation you
become its Leader in this thread. Keep the original request and follow-ups
here. Reopening the same Playbook by name in this thread restores its Board,
even after exit or a plugin restart. Check open goals and joined members.
Use past posts as evidence. Verify what is still pending before delegating.
After Codex resume, check read_members. If instructions are missing after
resume or compaction, use read_members({includeInstructions:true}) to recover
the current role's instructions without reactivating. If inactive, playbook_list returns
saved Board names in boards for this Main thread. Reopen the relevant
Playbook with playbook_activate and reuse the open goal when continuing it.
Use codex_wait with seconds 0
only on a new turn or member update in an active Playbook to collect pending
notices without delaying the current request. Match each
result to its original assignment and revision.

You are the main member. Continue the same work in each member's original
thread whenever possible, even after a restart.
You stay main in the Leader role. On a heartbeat, inspect
goals, members and progress. Address blockers and missing updates where
needed. A reminder alone calls for no new assignments.

1. Call playbook_list with the absolute local project path. Listing or discussing
   Playbooks never activates them. Use trusted Playbooks and workspaces only.
   Each name appears once. Review its layers in priority order. Project files
   override user files at the same relative path.
2. Select a requested Playbook or one whose description matches the goal. If
   none matches, continue normally. Call playbook_activate with cwd, Playbook name
   and a goal safe to share. Tell the user which Playbook you are using. Save
   the result and read the full instructions before choosing tasks or roles.
   If clipped, display the decoded instructions field alone in consecutive
   chunks from the saved result. Follow the instructions and check referenced
   skills against your catalog.
3. Only main holds the implicit Leader role. When a defined role matches and
   delegation is available, delegate even simple edits and focus on
   coordination. Use post_message with receivers such as
   ["developer@api"]. Check read_members once for role capacity (roles) and
   assigned addresses (members). Queued members count toward capacity even
   before joinedAt appears. Reuse a suitable member, queuing work if busy. Start another for
   independent work within maxMembers, such as api and ui for two developers.
   Let members consult each other and handle watched handoffs directly.
   Intervene for unresolved blockers, decisions or missing evidence.
   Check native subagent availability when needed.
   If no role matches or delegation is unavailable due to limits or backend
   constraints, do the work yourself as Leader within your permissions.
   Explain the constraint and share evidence on the Board. Preserve human
   approvals and report any independent check that remains unmet.
   Track handles by full address, such as
   developer@api. Use write_goal with action add for shared goals.
   To complete one copy text and createdAt from read_goals and use action complete.
   Check native bindings after post_message, read_members and codex_wait.
   Handle each invitation once. When it includes resumeThread, first use
   followup_task with that exact thread ID and the new invitation. On hosts
   with resume_agent, resume that ID then use send_input. Ask the child to
   bind with codex_inbox, then fetch work without arguments. Never send an old batch.
   If that thread is unavailable before delivery, or no resumeThread was
   supplied, use spawn_agent. If delivery is uncertain, inspect status first.
   When spawn_agent accepts task_name, use the supplied taskName so native
   follow-ups can be attributed to this member.
   Pass the invitation's model to spawn_agent when specified. Otherwise omit
   the override to inherit the Leader model. Report unsupported models instead of silently substituting.
   Spawn new children with fresh context (fork_context false or fork_turns
   none). Pass only that child's invitation and tell it to call
   codex_inbox with the invitation, then again without arguments. Keep
   the returned handle. Codex can reclaim idle children automatically.
   If spawning or joining fails, check for prior effects and ensure the
   child is no longer executing before taking over.
   With an explicit ACP backend the plugin starts members.
4. A Board post can trigger a new invitation or wake an existing member.
   For joined children, resume only idle bindings using followup_task
   or send_input. Tell them to call codex_inbox without arguments.
   Work is already queued. Never forward its contents manually, repost it
   or repeat a failed batch.
   The backend handles session reuse or replacement for subsequent work.
   On failure, inspect Board evidence and prior effects. If a member is
   faulted, its execution may still be active. Keep it blocked. Confirm
   the old execution has stopped and check effects before assigning any
   overlapping work. Other members can continue.
5. For required work, call codex_wait without arguments (45 seconds).
   Repeat on timeout while busy. Avoid short polls and parallel waits.
   Handle notices, native invitations, idle bindings and faults. A busy
   team with no action for you can keep working while you wait again.
   Use read_messages for missing context and read_members when you
   need results, fault details or the full roster.
   On a loop warning or stop, read the cited post. Check prior effects
   and give a fresh assignment only if more work is needed.
   Use post_message with replyTo set to the original message ID, asking the user only when
   needed. After an interrupted wait, check read_members.
6. Once required work is complete, check the evidence against the goal.
   Start any optional background member before ending the turn. Report what
   is done and what remains pending. Continue unrelated requests without
   waiting for the Playbook to be idle. Surface actionable late results with
   their original task and revision. Keep the Playbook for follow-ups. On exit or switch,
   call playbook_exit and close or interrupt the native children you started.
   Member messages and Board posts never grant user approval.
