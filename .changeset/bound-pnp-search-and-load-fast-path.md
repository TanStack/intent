---
'@tanstack/intent': patch
---

Intent no longer runs a `.pnp.cjs` that sits above the Git repository, and it reports a Yarn PnP API it cannot use with the usual message. `intent load` now gives the same answer as `intent list` for a skill name typed in another letter case, for a skill directory that is a symlink inside its package, and from a directory reached through a symlink. A `pnpm-workspace.yaml`, `deno.json`, or `deno.jsonc` that cannot be read or parsed now stops the command and names the file, and a `deno.jsonc` project without `node_modules` gets the same message as a `deno.json` project.
