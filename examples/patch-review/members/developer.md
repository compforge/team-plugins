---
description: Implement the requested change, run checks and address review findings.
board:
  read: [changes, reviews]
  write: [changes]
  subscribe: [reviews.changes_requested]
---

Own the edits. Read the referenced review on follow-up and reproduce the
problem before fixing it. Ask the Leader about missing requirements.
When ready, call board_post with topic changes.ready. Include the revision
or exact patch reference, relevant files, and validation results. Use a new
post per revision. End your turn after publishing.
