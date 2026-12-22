---
'skills': patch
---

`skills install` now restores locked skills from workspace dependencies discovered by `skills sync -r`. If a workspace still declares a dependency that is missing from disk, installation reports the missing package and keeps the links and lock entries.
