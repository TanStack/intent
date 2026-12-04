---
title: intent configure
id: intent-configure
---

`intent configure` shows or records this project's choices for a skill that declares options. A person or an agent can run it; it never prompts.

<!-- ::start:tabs variant="package-manager" mode="local-install" -->

@tanstack/intent@latest configure <package>#<skill> [<option>=<choice>...]

<!-- ::end:tabs -->

## Examples

<!-- ::start:tabs variant="package-manager" mode="local-install" -->

```text
@tanstack/intent@latest configure @acme/client#setup
@tanstack/intent@latest configure @acme/client#setup framework=tanstack-start
@tanstack/intent@latest configure @acme/client#setup framework=nextjs fragmentColocation=no
```

<!-- ::end:tabs -->

## Show every option

Without a choice, `intent configure` lists every option the skill declares: its question, all of its choices, and the choice in effect with its source (recorded, detected from an installed package, or the skill's default).

```text
Options for @acme/client#setup

framework: tanstack-start (detected from @tanstack/react-start)
  Which framework does this app use?
  Choices: nextjs, tanstack-start, react-router, other

queryLoading: suspense-hooks (default)
  How do you prefer to load your queries?
  Choices: loaders, suspense-hooks

spaMode: not applicable (applies when framework is react-router)
  Use SPA mode?
  Choices: yes, no

Record a choice with `pnpm exec intent configure @acme/client#setup <option>=<choice>`.
```

An option marked `not applicable` depends on an earlier option, and its condition is not met.

## Record a choice

With one or more `<option>=<choice>` arguments, `intent configure` writes the choices to `intent.options` in the nearest `package.json` and prints what it recorded:

```text
Recorded framework=tanstack-start for @acme/client#setup in package.json.
```

The change is an ordinary edit to `package.json`, so it appears in `git diff` and in code review.

## Behavior

- Applies the same `intent.skills` and `intent.exclude` rules as `intent load`
- Accepts only options the skill declares and only the choices each option lists
- Writes nothing when any argument is invalid, and reports every invalid argument
- Keeps the formatting and other content of `package.json`
- Updates an entry in place when it is recorded under the short skill name
- Records a choice for an option that is not applicable, and prints a note that it is not in effect

## Common errors

- No options file: `Skill "<package>#<skill>" has no options.json.`
- Unknown option: `Skill "<package>#<skill>" has no option "<option>". Options: <names>.`
- Value that is not a choice: `Option "<option>" must be one of: <choices>. Received "<value>".`
- Malformed argument: `Invalid choice "<argument>": expected <option>=<choice>.`

## Related

- [Configuration](../concepts/configuration)
- [intent load](./intent-load)
- [intent validate](./intent-validate)
