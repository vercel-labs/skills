---
'skills': patch
---

`skills list --agent` and `listSkills({ agents })` now omit skills in `.agents/skills` when none of the selected agents read that directory in the requested scope. Skills linked into a selected agent's own directory still appear.
