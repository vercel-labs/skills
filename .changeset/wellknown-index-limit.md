---
'skills': patch
---

Well-known skills indexes larger than 1 MiB can now be read by configuring `wellKnown.maxIndexSize` in local (`skills.config.yaml`) or global (`~/.config/skills/config.yaml`) YAML config, or via `wellKnown.maxIndexSize` in the programmatic API (accepts size strings such as `8MiB`, `512KiB`, or positive integer bytes, up to `64MiB`). An index over the limit reports `SKILLS_WELLKNOWN_INDEX_TOO_LARGE` with its URL and the effective limit instead of silently falling back to a direct download.
