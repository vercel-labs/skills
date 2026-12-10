---
'skills': patch
---

Unify skills.sh security audits across `add`, `update`, and `use`:

- Enrich flagged audit findings with provider status, severity, summary, categories, and direct provider review URLs across `add`, `update`, and `use` (falling back to compact alerts when detail enrichment is unavailable).
- Check selected skills in `skills use` before outputting the prompt or starting an agent (warnings go to stderr; `use --agent` asks for confirmation in a TTY when flagged).
- Default `skills add` confirmation to No when any selected skill is flagged, and include `flagged` and `findings` in `skills add --json` security output.
- Add `--bypass-audit` to `add`, `update`, and `use` to skip security audit checks.
