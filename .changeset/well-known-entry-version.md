---
'skills': patch
---

Well-known skills install and update again when their index entries contain a `version` field of their own. Since 1.11.0, that field made the CLI read the entry in the wrong index format, so `add` found no skills and `update` failed to check the source.
