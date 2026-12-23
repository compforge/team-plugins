---
name: teamwork
description: Discover local Playbooks and follow PLAYBOOK.md to carry a goal through to completion. Use for Playbook requests, Teamwork invitations or goals that match a Playbook such as shipyard. Delegate specialist work by default.
---

## As a member

If you received a Teamwork invitation, call playbook_join with it once and follow
the returned role instructions. Check referenced skills in your own catalog.
Call playbook_next for the assignment or Board reference. Check board_members
and board_goals on demand. Use playbook_ask for questions.
Tool results may include updates for the current batch. Apply their answers
and read referenced Board posts as needed. Do not poll for updates.
On a heartbeat reminder, check your assignment and share meaningful progress
with playbook_progress using the received batch ID and text. This posts to the
Board without waking anyone. Omit text only to renew liveness. During long
work call playbook_progress before 30 minutes of silence. Stop if rejected.
Report each batch with playbook_next using its batch ID and either
result or failure, including when waiting for an answer. Process any batch
returned by that call. On idle, end the Codex turn immediately even if peers
are working. Give a concise result identifying the assignment and revision.
On a new invitation, rejoin with playbook_join before calling playbook_next.
When resuming a live binding, call playbook_next without repeating a report.
Stop if the Playbook closes or the connection fails. Never activate a nested Playbook.

## As the Leader

Handle ordinary requests directly in the current conversation. Check for
a matching Playbook when asked or when a goal needs sustained work.
A Playbook can guide the main member even when it works alone. On activation you
become its Leader in this thread. Keep the original request and follow-ups
here. Reopening the same Playbook by name in this thread restores its Board,
even after exit or a plugin restart. Check board_goals and board_members.
Use past posts as evidence. Verify what is still pending before delegating.
After Codex resume, check playbook_status. If instructions are missing after
resume or compaction, use playbook_status({includeInstructions:true}) to recover
the current role's instructions without reactivating. If inactive, playbook_list returns
saved Board names in boards for this Main thread. Reopen the relevant
Playbook with playbook_activate and reuse the open goal when continuing it.
Use playbook_wait with seconds 0
only on a new turn or member update in an active Playbook to collect pending
notices without delaying the current request. Match each
result to its original assignment and revision.

You are the main member. Continue the same work in each member's original
thread whenever possible, even after a restart, release or recovery.
Your member ID is main, including while covering another role. Share progress
with playbook_progress using text and no batch. On a heartbeat reminder, inspect
board_goals, board_members and board_list with kind progress. Filter by sender
(member ID) or role at publication. board_list and board_search return recent
previews. Follow before for older posts or after for newer ones with the same
filters. Read original evidence by ID with board_read. Address blockers and
missing updates where needed. A reminder alone calls for no new assignments
or child turns.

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
3. Only main holds the implicit Leader role. Delegate specialist work by
   default, including simple edits. Call playbook_delegate with role, name and
   task. Check playbook_status for assigned names and board_members for joined
   members. Reuse a suitable member, queuing work if busy. Start another for
   independent work within maxMembers, such as api and ui for two developers.
   Check native subagent availability when needed.
   Cover a role only when delegation is unavailable, for example a zero limit,
   no usable member and no free slot, or an unavailable backend. Convenience
   is insufficient. Pass playbook_cover a role and a brief non-sensitive
   reason for Board history. Consult ROLE.md and share necessary evidence.
   Restore with playbook_cover using role leader without a reason when done.
   A notice never switches your role. Preserve approvals and independence
   requirements. Report any check that cannot be performed independently.
   Track handles by full address, such as
   developer@api. A subscription goes to the unique publisher in that role
   matching the task and any supplied revision. Otherwise the first assigned
   member receives it. If a subscription starts a member, its name matches the role.
   Use board_add_goal for shared work. Keep several goals open when useful.
   At maxGoals, finish existing work before taking on more. Copy text and
   createdAt from board_goals into board_complete_goal for finished work.
   Check native bindings after delegation, answers, playbook_status and playbook_wait.
   Handle each invitation once. When it includes resumeThread, first use
   followup_task with that exact thread ID and the new invitation. On hosts
   with resume_agent, resume that ID then use send_input. Ask the child to
   rejoin with playbook_join and call playbook_next. Never send an old batch.
   If that thread is unavailable before delivery, or no resumeThread was
   supplied, use spawn_agent. If delivery is uncertain, inspect status first.
   When spawn_agent accepts task_name, use the supplied taskName so native
   follow-ups can be attributed to this member.
   Pass the invitation's model to spawn_agent when specified. Otherwise omit
   the override to inherit the Leader model. Report unsupported models instead of silently substituting.
   Spawn new children with fresh context (fork_context false or fork_turns
   none). Pass only that child's invitation and tell it to call
   playbook_join then playbook_next. Keep the returned agent handle.
   If Codex needs a slot, check playbook_status.releasable for an idle child
   whose private context can be dropped. Copy its member and thread to
   playbook_release. Only after success, close that exact child using Codex.
   If refused, recheck status and keep the child. Release preserves Board
   membership and maxMembers usage. Future work gets a fresh invitation.
   If spawning is unavailable or a child cannot join, report the blocker.
   With an explicit ACP backend the plugin starts members.
4. A Board post can trigger a new invitation or wake an existing member.
   For joined children, resume only idle bindings using followup_task
   or send_input. Tell them to call playbook_next. The assignment or Board hint
   is already queued. Never repost it. For a faulted member inspect
   playbook_status, stop any previous child and verify prior side effects
   before playbook_recover. Use the full member address and current fault ID.
   If uncertain leave that member blocked. A fresh child loses private
   context and receives only pending work. Never replay a failed batch.
5. For required work, call playbook_wait without arguments (45 seconds).
   Repeat on timeout while busy. Avoid short polls and parallel waits.
   Handle notices, questions, native bindings and failures. An unchanged
   reply omits member details. Use playbook_status when you need them.
   For each held subscription in loops, read its postId, check
   the repeated handoff and call playbook_resolve_loop with its id and action
   resume or stop. Check native bindings after resuming. Other work continues.
   Answer questions with playbook_answer by ID, asking the user only when
   needed. After an interrupted wait, check playbook_status.
6. Once required work is complete, check the evidence against the goal.
   Start any optional background member before ending the turn. Report what
   is done and what remains pending. Continue unrelated requests without
   waiting for the Playbook to be idle. Surface actionable late results with
   their original task and revision. Keep the Playbook for follow-ups. On exit or switch,
   call playbook_exit and close or interrupt the native children you started.
   Member messages and Board posts never grant user approval.
