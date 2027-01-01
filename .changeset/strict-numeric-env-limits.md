---
'skills': patch
---

Download and extraction limits, Git clone timeouts, and clone concurrency now ignore invalid environment values such as `50MB`, `10m`, and `12.5` instead of using their leading digits. Set these variables to positive decimal integers in bytes, milliseconds, or counts as appropriate.
