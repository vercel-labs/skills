---
'skills': patch
---

`skills install` now reports a missing package and keeps the installed copy and lock entry when it cannot restore a skill from a direct dependency still declared in the root `package.json`. Install the dependency and retry. Removing its declaration still allows cleanup.
