---
'skills': patch
---

`skills sync --recursive` now skips packages excluded by workspace patterns such as `!./apps/legacy`, `!apps/unused/` and `!**/test/**`.
