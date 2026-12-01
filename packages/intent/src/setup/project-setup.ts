import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, join, relative } from 'node:path'
import { applyEdits, modify } from 'jsonc-parser'
import { repositoryWritePath } from '../shared/write-path.js'
import { errorMessage, isRecord } from '../shared/guards.js'
import { writeChanges } from '../maintainer/files.js'
import { resolveProjectContext } from '../core/project-context.js'
import { createIntentFsCache } from '../discovery/fs-cache.js'
import {
  findPackagesWithSkills,
  findWorkspaceRoot,
  readWorkspacePatterns,
} from '../core/workspace-patterns.js'
import type { FormattingOptions } from 'jsonc-parser'
import type { FileChange } from '../maintainer/files.js'
import type { IntentFsCache } from '../discovery/fs-cache.js'

export interface EditPackageJsonResult {
  added: Array<string>
  alreadyPresent: Array<string>
}

export interface SetupGithubActionsResult {
  workflows: Array<string>
  skipped: Array<string>
}

export interface MonorepoResult {
  package: string
  result: EditPackageJsonResult
}

interface TemplateVars {
  PACKAGE_LABEL: string
  INTENT_WORKFLOW_REF: string
  INTENT_ARTIFACTS: string
}

interface DetectedTemplateVars {
  vars: TemplateVars
  repo: string
}

// The pin belongs to the installed artifact. Never resolve a mutable release
// tag at setup time or silently weaken the pin when offline.
export function resolveIntentWorkflowRef(packageDir: string): string {
  const version = readPackageJson(packageDir).version
  try {
    const metadata = JSON.parse(
      readFileSync(join(packageDir, 'dist/workflow-ref.json'), 'utf8'),
    )
    if (
      metadata.version === version &&
      typeof metadata.commit === 'string' &&
      /^[0-9a-f]{40}$/.test(metadata.commit)
    )
      return validateWorkflowRef(`${metadata.commit} # v${version}`)
  } catch {
    // Report one actionable error for absent, invalid, or mismatched metadata.
  }
  throw new Error(
    'No immutable workflow reference is packaged for this Intent version. Install a release build, or set INTENT_WORKFLOW_REF to a verified full commit SHA for development.',
  )
}

function validateWorkflowRef(ref: string): string {
  if (!/^[0-9a-f]{40}(?: # v[0-9][A-Za-z0-9.+-]*)?$/.test(ref))
    throw new Error(
      'INTENT_WORKFLOW_REF must be a full 40-character commit SHA, optionally followed by a release version comment.',
    )
  return ref
}

function isGenericWorkspaceName(name: string, root: string): boolean {
  const normalized = name.trim().toLowerCase()
  return (
    normalized.length === 0 ||
    normalized === 'unknown' ||
    normalized === 'root' ||
    normalized === 'workspace' ||
    normalized === 'monorepo' ||
    normalized === basename(root).toLowerCase()
  )
}

function deriveWorkspacePackageName(
  root: string,
  repo: string,
  packageDirs: Array<string>,
): string {
  const repoName = repo.split('/').filter(Boolean).pop() || basename(root)

  for (const packageDir of packageDirs) {
    const pkgJson = readPackageJson(packageDir)
    const pkgName = typeof pkgJson.name === 'string' ? pkgJson.name : null
    if (pkgName?.startsWith('@')) {
      const scope = pkgName.split('/')[0]
      return `${scope}/${repoName}`
    }
  }

  return repoName
}

// A missing manifest means defaults. A manifest that exists and cannot be
// used must stop the run: a guessed label would be written into the workflow.
function readPackageJson(root: string): Record<string, unknown> {
  const pkgPath = join(root, 'package.json')
  let pkgJson: unknown
  try {
    const raw = readFileSync(pkgPath, 'utf8')
    pkgJson = JSON.parse(raw)
  } catch (err: unknown) {
    const isNotFound =
      err &&
      typeof err === 'object' &&
      'code' in err &&
      (err as NodeJS.ErrnoException).code === 'ENOENT'
    if (isNotFound) return {}
    throw new Error(`Cannot read ${pkgPath}: ${errorMessage(err)}`)
  }
  if (!isRecord(pkgJson)) {
    throw new Error(
      `Cannot read ${pkgPath}: package.json must contain an object.`,
    )
  }
  return pkgJson
}

function detectRepo(
  pkgJson: Record<string, unknown>,
  fallback: string,
): string {
  const intent = isRecord(pkgJson.intent) ? pkgJson.intent : undefined
  if (typeof intent?.repo === 'string') {
    return intent.repo
  }

  const { repository } = pkgJson
  const url = isRecord(repository) ? repository.url : repository
  if (typeof url === 'string') {
    return url
      .replace(/^git\+/, '')
      .replace(/\.git$/, '')
      .replace(/^https?:\/\/github\.com\//, '')
  }

  return fallback
}

function detectVars(
  root: string,
  packageDirs?: Array<string>,
): DetectedTemplateVars {
  const pkgJson = readPackageJson(root)
  const rawName = typeof pkgJson.name === 'string' ? pkgJson.name : 'unknown'
  const monorepoFallbackPkg = packageDirs?.[0]
    ? readPackageJson(packageDirs[0])
    : null
  const repo = detectRepo(
    pkgJson,
    detectRepo(monorepoFallbackPkg ?? {}, basename(root)),
  )

  let packageName = rawName
  if (packageDirs !== undefined && isGenericWorkspaceName(rawName, root)) {
    packageName = deriveWorkspacePackageName(root, repo, packageDirs)
  }

  return {
    vars: {
      PACKAGE_LABEL: packageName,
      INTENT_WORKFLOW_REF: '',
      INTENT_ARTIFACTS: '',
    },
    repo,
  }
}

function applyTemplate(content: string, vars: TemplateVars): string {
  return content
    .replace(/\{\{PACKAGE_LABEL\}\}/g, vars.PACKAGE_LABEL)
    .replace(/\{\{INTENT_WORKFLOW_REF\}\}/g, vars.INTENT_WORKFLOW_REF)
    .replace(/\{\{INTENT_ARTIFACTS\}\}/g, vars.INTENT_ARTIFACTS)
}

function detectFormatting(content: string): FormattingOptions {
  const indentation = content.match(/(?:^|\r?\n)([ \t]+)"/)?.[1] ?? '  '
  return {
    eol: content.includes('\r\n') ? '\r\n' : '\n',
    insertSpaces: !indentation.includes('\t'),
    tabSize: indentation.includes('\t') ? 1 : indentation.length,
  }
}

type PackageJsonAddition = {
  key: 'files' | 'keywords'
  entry: string
}

// With a duplicated key the edit lands on the first copy while JSON.parse and
// npm read the last one, so the added entry would be lost on every run.
function assertAdditionsRead(
  content: string,
  additions: Array<PackageJsonAddition>,
  pkgPath: string,
): void {
  const written = JSON.parse(content) as Record<string, unknown>
  for (const { key, entry } of additions) {
    const value = written[key]
    if (Array.isArray(value) && value.includes(entry)) continue
    throw new Error(
      `Cannot update ${pkgPath}: "${key}" appears more than once. Remove the duplicate key, then run the command again.`,
    )
  }
}

export function runEditPackageJson(root: string): EditPackageJsonResult {
  return editPackageJson(root, createIntentFsCache())
}

function editPackageJson(
  root: string,
  fsCache: IntentFsCache,
): EditPackageJsonResult {
  const result: EditPackageJsonResult = { added: [], alreadyPresent: [] }
  const context = resolveProjectContext({ cwd: root, fsCache })
  const packageRoot = context.packageRoot ?? root
  const pkgPath = join(packageRoot, 'package.json')

  if (!existsSync(pkgPath)) {
    console.error('No package.json found in ' + packageRoot)
    process.exitCode = 1
    return result
  }

  const raw = readFileSync(pkgPath, 'utf8')
  let pkg: unknown
  try {
    pkg = JSON.parse(raw)
  } catch (err) {
    const detail = err instanceof SyntaxError ? err.message : String(err)
    console.error(`Failed to parse ${pkgPath}: ${detail}`)
    process.exitCode = 1
    return result
  }

  if (!isRecord(pkg)) {
    throw new Error(
      `Cannot update ${pkgPath}: package.json must contain an object.`,
    )
  }
  // A value of another type is the user's data: replacing it with a new
  // array would delete it.
  const { keywords, files } = pkg
  if (keywords !== undefined && !Array.isArray(keywords)) {
    throw new Error(`Cannot update ${pkgPath}: "keywords" must be an array.`)
  }
  if (files !== undefined && !Array.isArray(files)) {
    throw new Error(`Cannot update ${pkgPath}: "files" must be an array.`)
  }

  // Each edit touches only the array it changes, so the indentation, line
  // endings, and key order of the file stay as the user wrote them.
  const formattingOptions = detectFormatting(raw)
  let content = raw
  const additions: Array<PackageJsonAddition> = []

  if (keywords?.includes('tanstack-intent')) {
    result.alreadyPresent.push('keywords: "tanstack-intent"')
  } else {
    const edits = modify(content, ['keywords', -1], 'tanstack-intent', {
      formattingOptions,
    })
    content = applyEdits(content, edits)
    additions.push({ key: 'keywords', entry: 'tanstack-intent' })
    result.added.push('keywords: "tanstack-intent"')
  }

  // An absent allowlist stays absent: npm publishes the whole package without
  // one, and a new allowlist would drop everything else, such as build output.
  if (files !== undefined) {
    // In monorepos, _artifacts lives at repo root, not under packages —
    // the negation pattern is a no-op and shouldn't be added.
    const requiredFiles = context.isMonorepo
      ? ['skills']
      : ['skills', '!skills/_artifacts']

    for (const entry of requiredFiles) {
      if (files.includes(entry)) {
        result.alreadyPresent.push(`files: "${entry}"`)
        continue
      }

      const edits = modify(content, ['files', -1], entry, { formattingOptions })
      content = applyEdits(content, edits)
      additions.push({ key: 'files', entry })
      result.added.push(`files: "${entry}"`)
    }
  }

  assertAdditionsRead(content, additions, pkgPath)
  if (result.added.length > 0) writeFileSync(pkgPath, content)

  for (const a of result.added) console.log(`✓ Added ${a}`)
  for (const a of result.alreadyPresent) console.log(`  Already present: ${a}`)

  return result
}

export function runEditPackageJsonAll(
  root: string,
): Array<MonorepoResult> | EditPackageJsonResult {
  const fsCache = createIntentFsCache()
  if (readWorkspacePatterns(root, fsCache) === null) {
    return editPackageJson(root, fsCache)
  }

  const pkgsWithSkills = findPackagesWithSkills(root, fsCache)
  if (pkgsWithSkills.length === 0) {
    console.log('No workspace packages with skills found.')
    return []
  }

  return pkgsWithSkills.map((pkgDir) => {
    const rel = relative(root, pkgDir) || '.'
    console.log(`\n── ${rel} ──`)
    return { package: rel, result: editPackageJson(pkgDir, fsCache) }
  })
}

export function planSetupGithubActions(
  root: string,
  metaDir: string,
  artifacts = '',
) {
  const fsCache = createIntentFsCache()
  const workspaceRoot = findWorkspaceRoot(root, fsCache) ?? root
  const packageDirs = findPackagesWithSkills(workspaceRoot, fsCache)
  const { vars, repo } = detectVars(
    workspaceRoot,
    packageDirs.length > 0 ? packageDirs : undefined,
  )
  // This label enters a YAML scalar and a GitHub Actions input. Package or
  // repository metadata must not introduce YAML or Actions expressions.
  if (!/^[A-Za-z0-9@._ /-]+$/.test(vars.PACKAGE_LABEL))
    throw new Error('Cannot generate a workflow with an unsafe package label.')
  if (artifacts && !/^[A-Za-z0-9@._ /-]+$/.test(artifacts))
    throw new Error(
      'Cannot generate a workflow with an unsafe planning directory.',
    )
  vars.INTENT_ARTIFACTS = artifacts
  const srcDir = join(metaDir, 'templates', 'workflows')
  const destDir = join(workspaceRoot, '.github', 'workflows')
  const skipped: Array<string> = []
  const templates: Array<{ path: string; content: string }> = []
  for (const entry of existsSync(srcDir) ? readdirSync(srcDir) : []) {
    const path = repositoryWritePath(workspaceRoot, join(destDir, entry))
    if (existsSync(path)) skipped.push(path)
    else
      templates.push({
        path,
        content: readFileSync(join(srcDir, entry), 'utf8'),
      })
  }
  // Existing workflows are preserved even in a development build with no pin.
  if (
    templates.some(({ content }) => content.includes('{{INTENT_WORKFLOW_REF}}'))
  )
    vars.INTENT_WORKFLOW_REF =
      (process.env.INTENT_WORKFLOW_REF
        ? validateWorkflowRef(process.env.INTENT_WORKFLOW_REF)
        : undefined) || resolveIntentWorkflowRef(join(metaDir, '..'))
  const changes: Array<FileChange> = templates.map(({ path, content }) => ({
    path,
    source: null,
    content: applyTemplate(content, vars),
  }))
  const workflows = changes.map((change) => change.path)
  const messages = [
    ...workflows.map((file) => `✓ Copied workflow: ${file}`),
    ...skipped.map((file) => `  Already exists: ${file}`),
  ]
  if (workflows.length === 0 && skipped.length === 0) {
    messages.push(
      'No templates directory found. Is @tanstack/intent installed?',
    )
  } else if (workflows.length > 0) {
    messages.push(
      `\nTemplate variables applied:`,
      `  Package:  ${vars.PACKAGE_LABEL}`,
      `  Repo:     ${repo}`,
    )
    if (vars.INTENT_WORKFLOW_REF)
      messages.push(`  Workflow: TanStack/intent@${vars.INTENT_WORKFLOW_REF}`)
    messages.push(
      `  Mode:     ${packageDirs.length > 0 ? `monorepo (${packageDirs.length} packages with skills)` : 'single package'}`,
    )
  }

  return { root: workspaceRoot, changes, workflows, skipped, messages }
}

export function runSetupGithubActions(
  root: string,
  metaDir: string,
): SetupGithubActionsResult {
  const plan = planSetupGithubActions(root, metaDir)
  writeChanges(plan.root, plan.changes)
  for (const message of plan.messages) console.log(message)
  return { workflows: plan.workflows, skipped: plan.skipped }
}
