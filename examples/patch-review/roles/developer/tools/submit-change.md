---
name: submit-change
description: Share the checked revision for review.
operation: write
topic: changes.ready
input:
  type: object
  required: [text]
  properties:
    text: {type: string, minLength: 1}
  additionalProperties: false
---

Identify the revision and include the evidence for your conclusion.
