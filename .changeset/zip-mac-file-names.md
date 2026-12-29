---
'skills': patch
---

Keep non-ASCII file names from zip archives made on a Mac. `ditto` and `zip` on macOS store UTF-8 names without the UTF-8 flag, so `références.md` was installed as `r├⌐f├⌐rences.md`.
