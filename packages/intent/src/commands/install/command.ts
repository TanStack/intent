import { relative } from 'node:path'
import { readSkillSourcesConfig } from '../../core/source-policy.js'
import { detectIntentRunner } from '../../discovery/package-manager.js'
import { fail } from '../../shared/cli-error.js'
import { formatIntentCommand } from '../../shared/command-runner.js'
import {
  coreOptionsFromGlobalFlags,
  noticeOptionsFromGlobalFlags,
  printNotices,
  printWarnings,
} from '../support.js'
import {
  buildIntentSkillGuidanceBlock,
  buildIntentSkillsBlock,
  buildMaintainerGuidanceBlock,
  findOtherManagedBlockFiles,
  planIntentSkillsBlock,
  resolveIntentSkillsBlockTargetPath,
  skipUnmappableSkills,
  writeIntentSkillsBlock,
} from './guidance.js'
import { setupInitialPermissions } from './permissions.js'
import type { IntentCoreOptions } from '../../core/index.js'
import type { IntentRunner } from '../../shared/command-runner.js'
import type { ScanResult } from '../../shared/types.js'
import type { GlobalScanFlags } from '../support.js'
import type { GuidanceNamespace } from './guidance.js'
import type { PermissionPrompts, PermissionSetupResult } from './permissions.js'

function buildInstallPrompt(packageManager: IntentRunner): string {
  const listCommand = formatIntentCommand(packageManager, 'list')
  const listGlobalCommand = formatIntentCommand(packageManager, 'list --global')
  const loadCommand = formatIntentCommand(
    packageManager,
    'load @scope/package#skill-name',
  )

  return `You are an AI assistant helping a developer set up skill-to-task mappings for their project.

Goal: create or update one agent config file with an intent-skills mapping block.

Hard rules:
- Do not report success until a file was created or updated, or an existing mapping block was confirmed.
- If skills are discovered and no mapping block exists, create AGENTS.md unless the user asks for another supported config file.
- If a mapping block already exists in a supported config file, update that file.
- Preserve all content outside the managed block unchanged.
- Store compact \`id\` values and runnable \`run\` commands in the managed block; do not write local paths.
- Never write absolute local file paths, node_modules paths, or package-manager-internal paths in the managed block.
- Verify the target file before your final response.

Follow these steps in order:

1. CHECK FOR EXISTING MAPPINGS
   Search the project's agent config files (AGENTS.md, CLAUDE.md, .cursorrules,
   .github/copilot-instructions.md) for a block delimited by:
     <!-- intent-skills:start -->
     <!-- intent-skills:end -->
   - If found: show the user the current mappings, keep that file as the source of truth,
     and ask "What would you like to update?" Then skip to step 4 with their requested changes.
   - If not found: continue to step 2.

2. DISCOVER AVAILABLE SKILLS
   Run: \`${listCommand}\`
   This scans project-local node_modules by default and outputs each package and skill's name,
   description, and source.
   If the user explicitly wants globally installed skills included, run:
   \`${listGlobalCommand}\`
   This works best in Node-compatible environments (npm, pnpm, Bun, or Deno npm interop
   with node_modules enabled).
   If no skills are found, do not create a config file. Report: "No intent-enabled skills found."

3. SCAN THE REPOSITORY
   Build a picture of the project's structure and patterns:
   - Read package.json for library dependencies
   - Survey the directory layout (src/, app/, routes/, components/, api/, etc.)
   - Note recurring patterns (routing, data fetching, auth, UI components, etc.)

   Mapping coverage rule:
   - Create mappings for all discovered actionable skills.
   - Do not omit an actionable skill only because the repo does not currently appear to use it.
   - Do not map reference, meta, maintainer, or maintainer-only skills by default.
   - Include slash-named sub-skills when no parent mapping exists, or when they describe distinct user tasks.
   - If the proposed block would exceed 12 mappings, show the full discovered list and ask which packages
     or skill groups to include before writing.
   - Add one fallback note telling the agent to run \`${listCommand}\` for less common local skills.

   Based on the repository scan and the coverage rule, propose the skill-to-task mappings.
   For each one explain:
   - The task or code area (in plain language the user would recognise)
   - Which skill applies and why

   Then ask: "What other tasks do you commonly use AI coding agents for?
   I'll create mappings for those too."
   Also ask: "I'll default to AGENTS.md unless you want another supported config file.
   Do you have a preference?"

4. WRITE THE MAPPINGS BLOCK
   Once you have the full set of mappings, write or update the agent config file.
   - If you found an existing intent-skills block, update that file in place.
   - Otherwise prefer AGENTS.md by default, unless the user asked for another supported file.
   - Do not stop after discovery. If skills were found, the task is incomplete until this file exists
     and contains the managed block.

   Use this exact block:

<!-- intent-skills:start -->
# TanStack Intent - before editing files, run the matching guidance command.
tanstackIntent:
  - id: "@scope/package#skill-name"
    run: "${loadCommand}"
    for: "describe the task or code area here"
<!-- intent-skills:end -->

   Rules:
   - Use the user's own words for \`for\` descriptions
   - Use compact \`id\` values in \`<package>#<skill>\` format
   - Include a \`run\` command that loads the matching \`id\`
   - Do not include machine-specific directories such as \`/Users/...\`, \`/home/...\`, \`/private/...\`,
     drive letters, temp workspace paths, \`.pnpm/\`, \`.bun/\`, or \`.yarn/\`.
   - Agents should run the \`run\` command before editing matching files
   - Keep entries concise - this block is read on every agent task
   - Preserve all content outside the block tags unchanged
   - If the user is on Deno, note that this setup is best-effort today and relies on npm interop

5. VERIFY AND REPORT
   Before reporting completion:
   - Confirm the target file exists
   - Confirm it contains both managed block markers
  - Confirm every mapping has \`id\`, \`run\`, and \`for\`
  - Confirm every \`id\` parses as \`<package>#<skill>\`
  - Confirm every \`run\` command loads the matching \`id\`
   - Confirm no path-like machine-specific values are stored in the managed block
   - Confirm every discovered actionable skill is mapped, skipped by rule, or deferred by user choice

   Final response must include:
   - The target file path
   - Whether it was created, updated, or already contained a valid block
   - The number of mappings
   - The verification result`
}

export interface InstallCommandOptions extends GlobalScanFlags {
  maintainer?: boolean
  dryRun?: boolean
  map?: boolean
  review?: boolean
  printPrompt?: boolean
}

export interface InstallCommandRuntime {
  isTTY?: boolean
  permissionPrompts?: PermissionPrompts
}

function thrownMessage(error: unknown): string {
  return error && typeof error === 'object' && 'message' in error
    ? String(error.message)
    : String(error)
}

function formatTargetPath(targetPath: string): string {
  return relative(process.cwd(), targetPath) || targetPath
}

function formatMappingCount(mappingCount: number): string {
  return `${mappingCount} ${mappingCount === 1 ? 'mapping' : 'mappings'}`
}

function printNoActionableSkills(
  warnings: Array<string>,
  notices: Array<string>,
  noticeOptions: { noNotices?: boolean },
): void {
  console.log('No intent-enabled skills found.')
  printWarnings(warnings)
  printNotices(notices, noticeOptions)
}

function printPlacementTip(targetPath: string): void {
  console.log(
    `Tip: Keep the intent-skills block near the top of ${formatTargetPath(targetPath)} so agents read it before task-specific instructions.`,
  )
}

function printWriteResult({
  mappingCount,
  status,
  targetPath,
}: {
  mappingCount: number
  status: 'created' | 'unchanged' | 'updated'
  targetPath: string
}): void {
  const target = formatTargetPath(targetPath)
  const content =
    mappingCount === 0
      ? 'skill loading guidance'
      : formatMappingCount(mappingCount)

  switch (status) {
    case 'created':
      console.log(`Created ${target} with ${content}.`)
      break
    case 'updated':
      console.log(`Updated ${target} with ${content}.`)
      break
    case 'unchanged':
      console.log(`No changes to ${target}; ${content} already current.`)
      break
  }
}

function otherBlockWarnings(
  targetPath: string,
  namespace: GuidanceNamespace,
): Array<string> {
  const target = formatTargetPath(targetPath)
  const otherFiles = findOtherManagedBlockFiles(
    process.cwd(),
    targetPath,
    namespace,
  )
  return otherFiles.map(
    (file) =>
      `${file} also contains an ${namespace} block. Only ${target} was updated.`,
  )
}

export async function runInstallCommand(
  options: InstallCommandOptions,
  scanIntentsOrFail: (coreOptions?: IntentCoreOptions) => Promise<ScanResult>,
  runtime: InstallCommandRuntime = {},
): Promise<void> {
  if (options.maintainer) {
    if (
      options.map ||
      options.review ||
      options.printPrompt ||
      options.global ||
      options.globalOnly
    ) {
      fail(
        '--maintainer cannot be combined with --map, --review, --print-prompt, --global, or --global-only.',
      )
    }
    const generated = buildMaintainerGuidanceBlock(detectIntentRunner())
    const namespace = 'intent-maintainer'
    if (options.dryRun) {
      const targetPath = resolveIntentSkillsBlockTargetPath(
        process.cwd(),
        namespace,
      )
      console.log(
        `Generated maintainer guidance for ${formatTargetPath(targetPath)}.`,
      )
      console.log(generated.block)
      return
    }
    const result = writeIntentSkillsBlock({
      ...generated,
      namespace,
      root: process.cwd(),
      skipWhenEmpty: false,
    })
    if (!result.targetPath) fail('Maintainer guidance target was not created.')
    console.log(
      `Maintainer guidance: ${result.status} ${formatTargetPath(result.targetPath)}.`,
    )
    console.log(
      'Maintainer instructions are installed. Run intent maintainer setup to initialize the command workflow.',
    )
    const staleBlockWarnings = otherBlockWarnings(result.targetPath, namespace)
    printWarnings(staleBlockWarnings)
    return
  }

  if (
    options.review &&
    (options.map || options.printPrompt || options.global || options.globalOnly)
  ) {
    fail(
      '--review cannot be combined with --map, --print-prompt, --global, or --global-only.',
    )
  }
  const isTTY = () => runtime.isTTY ?? process.stdin.isTTY === true
  if (options.review && !isTTY()) {
    fail(
      'Permission review requires an interactive terminal. Run `intent install --review` in a terminal.',
    )
  }
  if (options.printPrompt) {
    if (options.map || options.dryRun || options.global || options.globalOnly) {
      fail(
        '--print-prompt cannot be combined with --map, --dry-run, --global, or --global-only.',
      )
    }
    const prompt = buildInstallPrompt(detectIntentRunner())
    console.log(prompt)
    return
  }

  const coreOptions = coreOptionsFromGlobalFlags(options)
  const noticeOptions = noticeOptionsFromGlobalFlags(options)

  if (!options.map) {
    if (options.global || options.globalOnly) {
      fail('--global and --global-only cannot be used without --map.')
    }
    const policy = readSkillSourcesConfig(process.cwd())
    const packageManager = detectIntentRunner()
    const generated = buildIntentSkillGuidanceBlock(packageManager)
    const guidanceOptions = {
      ...generated,
      root: process.cwd(),
      skipWhenEmpty: false,
    }
    let permissions: PermissionSetupResult | null = null

    if (policy.mode === 'absent' || options.review) {
      if (!isTTY()) {
        fail(
          'Permissions: failed: intent.skills is not configured. Run `intent install` in an interactive terminal to review and confirm permissions.',
        )
      }

      // A guidance target that cannot be written must fail before the
      // permissions are saved: a later run skips the permission step. The
      // block is planned again at the write, after the prompts.
      try {
        planIntentSkillsBlock(guidanceOptions)
      } catch (error) {
        fail(`Guidance: failed: ${thrownMessage(error)}`)
      }

      try {
        permissions = await setupInitialPermissions({
          dryRun: options.dryRun,
          review: options.review,
          root: process.cwd(),
          runtime: {
            prompts:
              runtime.permissionPrompts ??
              (
                await import('./permission-prompts.js')
              ).createPermissionPrompts(),
          },
        })
      } catch (error) {
        fail(`Permissions: failed: ${thrownMessage(error)}`)
      }
      if (
        permissions.status === 'canceled' ||
        permissions.status === 'unavailable'
      )
        return
      console.log(
        options.dryRun
          ? 'Permissions: unchanged package.json (dry run).'
          : `Permissions: ${permissions.status} package.json.`,
      )
    }

    if (options.dryRun) {
      const targetPath = resolveIntentSkillsBlockTargetPath(process.cwd())
      console.log(
        `Generated skill loading guidance for ${formatTargetPath(targetPath)}.`,
      )
      console.log(generated.block)
      return
    }

    const available =
      permissions && !permissions.available ? await scanIntentsOrFail() : null
    try {
      const result = writeIntentSkillsBlock(guidanceOptions)

      if (!result.targetPath) {
        fail('Install guidance target was not created.')
      }

      const target = formatTargetPath(result.targetPath)
      if (permissions) {
        console.log(`Guidance: ${result.status} ${target}.`)
      } else {
        printWriteResult(result)
        console.log('To change permissions, run intent install --review.')
      }
      printPlacementTip(result.targetPath)
      if (permissions) {
        const packages =
          available?.packages.filter((pkg) => pkg.skills.length > 0) ?? []
        const packageCount = permissions.available?.packages ?? packages.length
        const skillCount =
          permissions.available?.skills ??
          packages.reduce((count, pkg) => count + pkg.skills.length, 0)
        console.log(
          `Available: ${skillCount} ${skillCount === 1 ? 'skill' : 'skills'} from ${packageCount} ${packageCount === 1 ? 'package' : 'packages'}.`,
        )
        if (skillCount > 0) {
          console.log(`Next: ${formatIntentCommand(packageManager, 'list')}`)
        } else {
          console.log('To change permissions, run intent install --review.')
        }
      }
      const staleBlockWarnings = otherBlockWarnings(
        result.targetPath,
        'intent-skills',
      )
      printWarnings(staleBlockWarnings)
      return
    } catch (error) {
      if (permissions) fail(`Guidance: failed: ${thrownMessage(error)}`)
      throw error
    }
  }

  const discovered = await scanIntentsOrFail(coreOptions)
  const runner = detectIntentRunner()
  const scanResult = skipUnmappableSkills(discovered, runner)
  const generated = buildIntentSkillsBlock(scanResult, runner)

  if (options.dryRun) {
    if (generated.mappingCount === 0) {
      printNoActionableSkills(
        scanResult.warnings,
        scanResult.notices,
        noticeOptions,
      )
      return
    }

    const targetPath = resolveIntentSkillsBlockTargetPath(process.cwd())
    console.log(
      `Generated ${formatMappingCount(generated.mappingCount)} for ${formatTargetPath(targetPath)}.`,
    )
    console.log(generated.block)
    printWarnings(scanResult.warnings)
    printNotices(scanResult.notices, noticeOptions)
    return
  }

  const result = writeIntentSkillsBlock({
    ...generated,
    root: process.cwd(),
  })

  if (!result.targetPath) {
    printNoActionableSkills(
      scanResult.warnings,
      scanResult.notices,
      noticeOptions,
    )
    return
  }

  printWriteResult(result)
  printPlacementTip(result.targetPath)

  const staleBlockWarnings = otherBlockWarnings(
    result.targetPath,
    'intent-skills',
  )
  printWarnings([...scanResult.warnings, ...staleBlockWarnings])
  printNotices(scanResult.notices, noticeOptions)
}
