# @tanstack/intent

A CLI for library maintainers to generate, validate, and ship [Agent Skills](https://agentskills.io) alongside their npm packages.

## The problem

Your docs are good. Your types are solid. Your agent still gets it wrong.

Docs target humans who browse. Types check individual API calls but can't encode intent. Training data snapshots the ecosystem as it _was_, mixing versions with no way to tell which applies. Once a breaking change ships, models develop a permanent split-brain — training data contains _both_ versions forever with no way to disambiguate.

The ecosystem already moves toward agent-readable knowledge — Cursor rules, CLAUDE.md files, skills directories. But delivery is stuck in copy-paste: hunt for a community-maintained rules file, paste it into your config, repeat for every tool. No versioning, no update path, no staleness signal.

## Skills: versioned knowledge in your package manager

A skill is a short, versioned document that tells agents how to use a specific capability of your library — correct patterns, common mistakes, and when to apply them. Skills ship inside your package and travel with the tool via your normal package manager update flow — not the model's training cutoff, not community-maintained rules files, not prompt snippets in READMEs. Versioned knowledge the maintainer owns, updated when the package updates.

Each skill declares its source docs. When those docs change, the CLI flags the skill for review. One source of truth, one derived artifact that stays in sync.

The [Agent Skills spec](https://agentskills.io) is an open standard already adopted by VS Code, GitHub Copilot, OpenAI Codex, Cursor, Claude Code, Goose, Amp, and others.

## Quick Start

### Command runners

Use whichever command runner matches your environment:

| Tool | Pattern                                      |
| ---- | -------------------------------------------- |
| npm  | `npx @tanstack/intent@latest <command>`      |
| pnpm | `pnpm dlx @tanstack/intent@latest <command>` |
| bun  | `bunx @tanstack/intent@latest <command>`     |

If you use Deno, support is best-effort today via `npm:` interop with `node_modules` enabled. First-class Deno runtime support is not implemented yet.

### For library consumers

Set up skill loading guidance in your project's agent config files (CLAUDE.md, .cursorrules, etc.):

```bash
npx @tanstack/intent@latest install
```

No per-library setup. No hunting for rules files. Install the package, run `npx @tanstack/intent@latest install` through your preferred command runner, and Intent writes guidance that tells your agent to discover and load matching package skills. Update the package, and skills update too. Pass `--map` if you want explicit task-to-skill mappings in your agent config.

List available skills from local installed packages:

```bash
npx @tanstack/intent@latest list
```

Include global packages explicitly:

```bash
npx @tanstack/intent@latest list --global
```

Load an installed skill:

```bash
npx @tanstack/intent@latest load @tanstack/query#fetching
```

### For library maintainers

Set up the maintainer workflow, which also copies the CI workflow, then register each skill beside the package that owns it:

```bash
npx @tanstack/intent@latest maintainer setup
npx @tanstack/intent@latest maintainer add caching --domain queries --description "Use when caching queries." --source "src/**"
```

Your coding agent authors the guidance with `intent maintainer meta generate-skill`. `maintainer status`, `sync`, `review`, and `check` keep the planning records, package metadata, and source reviews consistent.

Validate your skill files:

```bash
npx @tanstack/intent@latest maintainer validate
```

In a monorepo, you can validate a package from the repo root:

```bash
npx @tanstack/intent@latest maintainer validate packages/router/skills
```

Check for skills that have fallen behind their sources:

```bash
npx @tanstack/intent@latest maintainer stale
```

From a monorepo root, `intent maintainer stale` checks every workspace package that ships skills. To scope it to one package, pass a directory like `intent maintainer stale packages/router`.

Copy CI workflow templates into your repo so validation and staleness checks can run in GitHub Actions:

```bash
npx @tanstack/intent@latest setup
```

## Compatibility

| Environment    | Status      | Notes                                              |
| -------------- | ----------- | -------------------------------------------------- |
| Node.js + npm  | Supported   | Use `npx @tanstack/intent@latest <command>`        |
| Node.js + pnpm | Supported   | Use `pnpm dlx @tanstack/intent@latest <command>`   |
| Node.js + Bun  | Supported   | Use `bunx @tanstack/intent@latest <command>`       |
| Deno           | Best-effort | Requires `npm:` interop and `node_modules` support |
| Yarn PnP       | Supported   | Uses Yarn's PnP API when `node_modules` is absent  |

## Monorepos

- Run `npx @tanstack/intent@latest setup` from either the repo root or a package directory. Intent detects the workspace root and writes workflows to the repo-level `.github/workflows/` directory.
- Generated workflows are monorepo-aware: validation loops over workspace packages with skills, and staleness checks run from the workspace root.
- Run `npx @tanstack/intent@latest maintainer validate packages/<pkg>/skills` from the repo root to validate one package without root-level packaging warnings.
- Run `npx @tanstack/intent@latest maintainer stale` from the repo root to check workspace packages with skills and public workspace packages missing skill or `_artifacts` coverage, or `intent maintainer stale packages/<pkg>` to check one package.

## Keeping skills current

The real risk with any derived artifact is staleness. `npx @tanstack/intent@latest maintainer stale` flags skills whose source docs have changed, generated skills that drift from `_artifacts`, and public workspace packages missing coverage. CI templates catch drift before it ships.

## CLI Commands

| Command                                                       | Description                                           |
| ------------------------------------------------------------- | ----------------------------------------------------- |
| `npx @tanstack/intent@latest install`                         | Set up skill loading guidance in agent config files   |
| `npx @tanstack/intent@latest hooks install`                   | Install hook enforcement for supported agents         |
| `npx @tanstack/intent@latest list [--json]`                   | Discover local intent-enabled packages                |
| `npx @tanstack/intent@latest load <use>`                      | Load `<package>#<skill>` SKILL.md content             |
| `npx @tanstack/intent@latest maintainer meta`                 | List meta-skills for library maintainers              |
| `npx @tanstack/intent@latest maintainer <action>`             | Set up, author, synchronize, review, and check skills |
| `npx @tanstack/intent@latest maintainer validate [dir]`       | Validate SKILL.md files                               |
| `npx @tanstack/intent@latest setup`                           | Copy CI templates into your repo                      |
| `npx @tanstack/intent@latest maintainer stale [dir] [--json]` | Check skills for version drift                        |

## License

[MIT](./LICENSE)
