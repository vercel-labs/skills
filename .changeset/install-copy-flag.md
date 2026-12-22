---
'skills': minor
---

`skills install --copy` copies skills into agent directories instead of linking them, whatever mode `skills-lock.json` records. It covers restored, already installed and `node_modules` skills. Unless the lock is frozen, it records the copy mode so later installs and updates keep the copies.
