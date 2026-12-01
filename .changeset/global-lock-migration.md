---
'skills': patch
---

Global lock files from older CLI versions are migrated instead of discarded. Entries keep their source and path, `list` and `remove` still see them, and `update` fills in the missing folder hash on the first run.
