---
'skills': patch
---

Skills from a cloned repository now install with the files their symlinks point to elsewhere in the same repository, such as a shared `docs` folder or the root `package.json`. Before, the installer skipped these links, so such skills installed incomplete, and a skill folder made only of such links was refused. Links that leave the repository or point into its `.git` folder are still skipped, and skills from a local path still keep links inside the skill folder only. A project lock entry for a skill with such links gets a new hash: run `skills update` once, because `install --frozen-lockfile` reports the skill as changed until then.
