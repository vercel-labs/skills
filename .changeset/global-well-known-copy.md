---
'skills': patch
---

`installSkills()` now records `mode: 'copy'` for global well-known skills so `skills update` refreshes every installed copy. If a copy is already stale, reinstall the skill once with the same agents and copy mode to refresh it and repair the lock.
