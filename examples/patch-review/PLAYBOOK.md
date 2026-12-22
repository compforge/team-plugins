---
spec: "0.3"
name: patch-review
description: Implement a small patch and have another agent independently review each revision.
roles: [developer, reviewer]
---

Agree on the requested outcome, scope and checks. Use playbook_delegate once to
give the developer the task. The reviewer subscribes to changes.ready and the
developer subscribes to reviews.changes_requested. Let them handle revisions.

Answer questions from the current goal and project evidence. Ask the user if
a product decision remains open, then use playbook_answer. When work settles,
read changes and reviews. Check that the latest revision was approved, the
requested behavior was tested and any remaining risks are explained.
A stalled or failed review needs a decision. Report the result and evidence.
Never publish or merge changes without the user's authorization.
