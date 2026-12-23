---
spec: "0.4"
name: patch-review
description: Implement a scoped patch and obtain an independent review.
roles: [developer, reviewer]
watch: [reviews.approved]
---

Agree on scope and checks. Send the request directly to the developer.
Answer blockers by replying to the original question. Check the review
against the latest patch before reporting results. Stay within authorization.
