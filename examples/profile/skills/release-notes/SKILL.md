---
name: release-notes
description: Write release notes from the commits since the last tag. Use when asked for release notes or a changelog entry.
---

1. Run `git log $(git describe --tags --abbrev=0)..HEAD --oneline`.
2. Group the commits into Features, Fixes and Internal.
3. Write one plain sentence per user-facing change. Leave out Internal unless asked.
