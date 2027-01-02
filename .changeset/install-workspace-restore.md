---
'skills': patch
---

`skills install` now restores locked skills from workspace dependencies discovered by `skills sync -r`. A missing dependency in one workspace no longer blocks another workspace from providing the locked skill. If the dependency is still declared but unavailable across all workspaces, installation reports the missing package and keeps the links and lock entries.
