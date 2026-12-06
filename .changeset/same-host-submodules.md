---
'skills': patch
---

Git submodules of a cloned skill repository are now initialized only when they live on the same host as the repository. Others are skipped with a `SKILLS_SUBMODULE_OTHER_HOST` warning, because an untrusted `.gitmodules` could otherwise make Git connect to any host with your SSH keys or credential helpers. Set `SKILLS_ALLOW_CROSS_HOST_SUBMODULES=1` to also clone submodules on other hosts from a repository you trust.
