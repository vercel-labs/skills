---
'skills': minor
---

`skills check --json` prints a read-only JSON array with one entry per selected skill (aligned with `skills update --json`) without requiring `-y`, including `up_to_date`, `outdated`, `missing`, `modified`, `skipped`, and `failed` statuses. Progress goes to stderr and the usual check exit codes still apply.
