---
'skills': patch
---

Cloning works again when the environment sets Git variables such as `GIT_EXEC_PATH`, `GIT_TEMPLATE_DIR` or `core.fsmonitor`, as apps with their own bundled Git do (GitHub Desktop, the GitHub Copilot app). Variables that point Git at the caller's own repository, such as `GIT_DIR` or `GIT_INDEX_FILE` inside a Git hook, no longer leak into clones: before, they made the clone read or even change the caller's repository. Hooks and fsmonitor from a cloned repository never run, even when the caller sets a relative `core.hooksPath`.
