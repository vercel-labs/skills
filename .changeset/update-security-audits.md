---
'skills': patch
---

`skills update` checks updates against the security audits on skills.sh before reinstalling them. For a flagged skill it shows the findings, with a link to its audit page, and asks before installing it; with `-y` it installs the update and warns. As with `add`, audits are only requested for public GitHub repositories, once per repository.
