---
'skills': patch
---

`skills sync` now reads `devSkills` from the project's root `package.json`. Use it for skills that contributors need but consumers shouldn't install. Dependencies and workspace packages selected by `--recursive` still share only `skills`.
