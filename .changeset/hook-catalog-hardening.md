---
'@tanstack/intent': patch
---

Skill descriptions written to `AGENTS.md` and the session hook catalog no longer carry invisible format characters such as bidi overrides, zero-width characters, and Unicode tag characters, and `intent maintainer validate` warns when a description contains them. The session catalog now stays within the 10,000-character hook context limit: when every skill does not fit, it lists the skills that fit and names the `list` command for the rest.
