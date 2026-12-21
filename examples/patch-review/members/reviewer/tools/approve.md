---
name: approve
description: Confirm review of the exact revision.
operation: write
topic: reviews.approved
input:
  type: object
  required: [text]
  properties:
    text: {type: string, minLength: 1}
  additionalProperties: false
---

Identify the revision and include the evidence for your conclusion.
