---
'skills': patch
---

`skills remove` now rejects unknown options instead of ignoring them, so `--dry-run` and misspelled flags like `--agnet` cannot remove skills from every agent.
