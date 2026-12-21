---
name: request-changes
description: Request a fix for a blocking finding.
operation: write
topic: reviews.changes_requested
input:
  type: object
  required: [text]
  properties:
    text: {type: string, minLength: 1}
  additionalProperties: false
---

Identify the revision and include the evidence for your conclusion.
