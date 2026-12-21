---
'skills': patch
---

`skills sync` and `skills add --gitignore` now read bracket expressions in your `.gitignore` the way Git does. A rule with a backwards range such as `[z-a]` no longer fails the update with `Could not update .gitignore: Invalid regular expression`, and rules that use a named class (`[[:alpha:]]`), a leading `]` (`[]x]`) or a backslash before a letter (`[\w]`) are no longer misread when deciding which skill paths still need an ignore entry.
