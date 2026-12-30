---
'skills': patch
---

`skills remove --agent universal` keeps a project skill in `skills-lock.json` when a subagent still has its own copy, so `skills update` can refresh that copy.
