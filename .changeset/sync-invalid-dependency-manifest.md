---
'skills': patch
---

`skills sync` no longer removes skills and lock entries when a dependency or workspace `package.json` is truncated or not valid JSON. It warns with `SKILLS_INVALID_PACKAGE_JSON`, naming the manifest and the reason, and removes nothing until the file can be read again. Also unifies `SKILLS_INVALID_ROOT_PACKAGE_JSON` (introduced in `1.11.0`) into `SKILLS_INVALID_PACKAGE_JSON`.
