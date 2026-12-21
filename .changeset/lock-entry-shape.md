---
'skills': patch
---

A lock file whose `skills` field is an array, or that holds a `null` or non-object entry, is now reported as invalid. Before, `add -g` reported success while the new entry was dropped on write, and a `null` entry crashed with a TypeError.
