---
'@tanstack/intent': patch
---

`intent install` now makes fewer file reads and scans `node_modules` once instead of twice on a first install.
