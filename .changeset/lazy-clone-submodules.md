---
'skills': patch
---

`add` no longer fetches every submodule of a cloned repository up front. It first fetches only the submodules in the folders where it searches for skills, then the submodules inside the skills it finds. It fetches every submodule, as before, with `--full-depth`, when a symlink points into a submodule it has not fetched, when a submodule has no `.gitmodules` entry, or when that search finds no skill or does not find a requested one. Repositories whose large submodules are outside the folders searched for skills install in seconds instead of minutes.
