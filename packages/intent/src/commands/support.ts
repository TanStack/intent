import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fail, isCliFailure } from '../shared/cli-error.js'
import { errorMessage } from '../shared/guards.js'
import { resolveProjectContext } from '../core/project-context.js'
import { createIntentFsCache } from '../discovery/fs-cache.js'
import {
  findWorkspacePackages,
  findWorkspaceRoot,
} from '../core/workspace-patterns.js'
import type { IntentCoreOptions } from '../core/index.js'
import type { IntentFsCache } from '../discovery/fs-cache.js'
import type { NoticeOutputOptions } from '../shared/cli-output.js'
import type {
  ScanOptions,
  ScanResult,
  StalenessReport,
} from '../shared/types.js'

export { printNotices, printWarnings } from '../shared/cli-output.js'

export interface GlobalScanFlags {
  debug?: boolean
  global?: boolean
  globalOnly?: boolean
  notices?: boolean
}

interface StaleTargetResult {
  reports: Array<StalenessReport>
  workflowAdvisories?: Array<string>
  fromInstalledDependencies?: boolean
}

export const INTENT_CHECK_SKILLS_WORKFLOW_VERSION = 6

// Startup keeps shared/cli-error.ts free of imports, so this lives with the commands.
export function failureMessage(err: unknown): string {
  return isCliFailure(err) ? err.message : errorMessage(err)
}

export function getMetaDir(): string {
  return findMetaDir(dirname(fileURLToPath(import.meta.url)))
}

// Walks up to the first meta/ directory so the same code works from
// src/commands/ and the flat bundled dist/.
export function findMetaDir(startDir: string): string {
  let dir = startDir
  for (let limit = 0; limit < 10; limit++) {
    const candidate = join(dir, 'meta')
    if (existsSync(candidate) && statSync(candidate).isDirectory())
      return candidate
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return join(startDir, '..', '..', 'meta')
}

export function getCheckSkillsWorkflowAdvisories(root: string): Array<string> {
  const workflowPath = join(root, '.github', 'workflows', 'check-skills.yml')
  let content: string
  try {
    content = readFileSync(workflowPath, 'utf8')
  } catch (error) {
    // Only an absent workflow has nothing to update. An unreadable one must
    // not pass as up to date.
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return []
    throw new Error(`Cannot read ${workflowPath}: ${errorMessage(error)}`)
  }

  const versionMatch = content.match(/intent-workflow-version:\s*(\d+)/)
  const installedVersion = versionMatch ? Number(versionMatch[1]) : 0
  if (installedVersion >= INTENT_CHECK_SKILLS_WORKFLOW_VERSION) return []

  return [
    `Intent workflow update available: review ${relative(process.cwd(), workflowPath) || workflowPath}, then move it aside and run the installed \`intent setup\` to regenerate it. Setup preserves existing workflows.`,
  ]
}

export async function scanIntentsOrFail(
  coreOptions: IntentCoreOptions = {},
  fsCache?: IntentFsCache,
): Promise<ScanResult> {
  const { scanForPolicedIntents } = await import('../core/source-policy.js')

  try {
    const scanOptions = { ...scanOptionsFromGlobalFlags(coreOptions), fsCache }
    const { scan } = scanForPolicedIntents({
      cwd: process.cwd(),
      scanOptions,
      coreOptions,
    })
    return scan
  } catch (err) {
    fail(errorMessage(err))
  }
}

function scanOptionsFromGlobalFlags(options: GlobalScanFlags): ScanOptions {
  if (options.globalOnly) {
    return { scope: 'global' }
  }

  if (options.global) {
    return { scope: 'local-and-global' }
  }

  return { scope: 'local' }
}

export function coreOptionsFromGlobalFlags(
  options: GlobalScanFlags,
): IntentCoreOptions {
  if (options.global && options.globalOnly) {
    fail('Use either --global or --global-only, not both.')
  }

  return {
    debug: options.debug,
    global: options.global,
    globalOnly: options.globalOnly,
  }
}

export function noticeOptionsFromGlobalFlags(
  options: GlobalScanFlags,
): NoticeOutputOptions {
  return { noNotices: options.notices === false }
}

export function appendGithubSummary(lines: Array<string>): void {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY
  if (summaryPath) appendFileSync(summaryPath, lines.join('\n'))
}

function formatDebugValue(value: string | number | Array<string>): string {
  if (Array.isArray(value)) {
    return value.length > 0 ? value.join(', ') : '(none)'
  }

  return String(value)
}

export function printDebugInfo(
  title: string,
  fields: Array<[label: string, value: string | number | Array<string>]>,
): void {
  console.error(`Debug: ${title}`)
  for (const [label, value] of fields) {
    console.error(`  ${label}: ${formatDebugValue(value)}`)
  }
}

export async function resolveStaleTargets(
  targetDir?: string,
  fsCache = createIntentFsCache(),
): Promise<StaleTargetResult> {
  const resolvedRoot = targetDir
    ? resolve(process.cwd(), targetDir)
    : process.cwd()
  // A mistyped path would otherwise resolve to the enclosing package and
  // report that package as checked.
  if (targetDir && !existsSync(resolvedRoot))
    fail(`Skills directory not found: ${resolvedRoot}`)
  const context = resolveProjectContext({
    cwd: process.cwd(),
    targetPath: targetDir,
    fsCache,
  })
  const advisoryRoot =
    context.workspaceRoot ?? context.packageRoot ?? resolvedRoot
  const workflowAdvisories = getCheckSkillsWorkflowAdvisories(advisoryRoot)
  const { buildWorkspaceCoverageSignals, checkStaleness, readPackageName } =
    await import('../staleness/index.js')
  const isWorkspaceRootTarget =
    context.workspaceRoot !== null && resolvedRoot === context.workspaceRoot

  if (
    context.packageRoot &&
    !isWorkspaceRootTarget &&
    (context.targetSkillsDir !== null || context.workspaceRoot === null)
  ) {
    return {
      reports: [
        await checkStaleness(
          context.packageRoot,
          readPackageName(context.packageRoot, fsCache),
          context.workspaceRoot ?? context.packageRoot,
          { fsCache },
        ),
      ],
      workflowAdvisories,
    }
  }

  const workspaceRoot =
    context.workspaceRoot ?? findWorkspaceRoot(resolvedRoot, fsCache)
  if (workspaceRoot) {
    const packageDirs = findWorkspacePackages(workspaceRoot, fsCache)
    const packageDirsWithSkills = packageDirs.filter(
      (dir) => fsCache.findSkillFiles(join(dir, 'skills')).length > 0,
    )
    const { readIntentArtifacts } =
      await import('../staleness/artifact-coverage.js')
    const artifacts = readIntentArtifacts(workspaceRoot)
    const reports = await Promise.all(
      packageDirsWithSkills.map((packageDir) =>
        checkStaleness(
          packageDir,
          readPackageName(packageDir, fsCache),
          workspaceRoot,
          { fsCache, artifacts },
        ),
      ),
    )
    const coverageSignals = buildWorkspaceCoverageSignals({
      artifactRoot: workspaceRoot,
      artifacts,
      packageDirs,
      fsCache,
    })
    if (coverageSignals.length > 0) {
      reports.push({
        library: relative(process.cwd(), workspaceRoot) || 'workspace',
        currentVersion: null,
        skillVersion: null,
        versionDrift: null,
        skills: [],
        signals: coverageSignals,
      })
    }

    if (reports.length > 0) {
      return {
        reports,
        workflowAdvisories,
      }
    }
  }

  if (existsSync(join(resolvedRoot, 'skills'))) {
    return {
      reports: [
        await checkStaleness(resolvedRoot, undefined, resolvedRoot, {
          fsCache,
        }),
      ],
      workflowAdvisories,
    }
  }

  const staleResult = await scanIntentsOrFail({}, fsCache)
  return {
    reports: await Promise.all(
      staleResult.packages.map((pkg) =>
        checkStaleness(pkg.packageRoot, pkg.name, pkg.packageRoot, { fsCache }),
      ),
    ),
    workflowAdvisories,
    fromInstalledDependencies: true,
  }
}
