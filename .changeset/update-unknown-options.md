---
'skills': patch
---

`skills update` and `skills check` now reject unknown options instead of ignoring them, so a flag like `--dry-run` exits with `Unknown option: --dry-run` instead of running a real update.
