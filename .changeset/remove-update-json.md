---
'skills': minor
---

`skills remove` and `skills update` accept `--json`. Each prints one JSON array on stdout with a per-skill `status` (`removed`, `not_found`, `skipped`, `failed` for remove; `updated`, `up_to_date`, `skipped`, `failed` for update) and sends progress to stderr. Both need `-y` (remove also needs skill names or `--all`) and print a `failed` entry instead of prompting.
