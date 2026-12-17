---
description: Rules for database migrations
globs: "migrations/**"
apply: glob
---

- Migrations are append-only. Never edit one that has been merged.
- Every migration needs a matching down step.
