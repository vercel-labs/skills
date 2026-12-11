---
'skills': patch
---

`skills remove` no longer queries GitHub for repo visibility when telemetry is turned off with `--no-telemetry` or `telemetry: false`, and, like the other commands, no longer treats `DISABLE_TELEMETRY=0` or `DO_NOT_TRACK=0` (or `false`) as an opt-out.
