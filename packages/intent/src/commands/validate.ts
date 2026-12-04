import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import {
  basename,
  dirname,
  join,
  parse as parsePath,
  relative,
  resolve,
} from 'node:path'
import { isMap, parseDocument, parse as parseYaml } from 'yaml'
import { resolveProjectContext } from '../core/project-context.js'
import { findWorkspacePackages } from '../core/workspace-patterns.js'
import { createIntentFsCache } from '../discovery/fs-cache.js'
import { writeChanges } from '../maintainer/files.js'
import { fail } from '../shared/cli-error.js'
import { readScalarField } from '../shared/frontmatter.js'
import { errorMessage, isRecord } from '../shared/guards.js'
import { repositoryWritePath } from '../shared/write-path.js'
import { readIntentArtifacts } from '../staleness/artifact-coverage.js'
import {
  checkSkillBlocks,
  skillLinks,
  summarizeSkillExamples,
} from '../validate/blocks.js'
import {
  agentSkillNamePattern,
  planFrontmatterRepair,
} from '../validate/repairs.js'
import {
  appendGithubSummary,
  failureMessage,
  printWarnings,
} from './support.js'
import type { ProjectContext } from '../core/project-context.js'
import type { IntentFsCache } from '../discovery/fs-cache.js'
import type { FileChange } from '../maintainer/files.js'
import type { IntentArtifactSkill } from '../shared/types.js'
import type { SkillBlockCache } from '../validate/blocks.js'

interface ValidationIssue {
  file: string
  message: string
}

interface FrontmatterFixPlan extends FileChange {
  file: string
  changes: Array<string>
}

export interface ValidateCommandOptions {
  check?: boolean
  fix?: boolean
  patch?: boolean
  githubSummary?: boolean
  setVersion?: string
}

type ValidationOutcome = 'passed' | 'skipped'

interface ValidationSummary {
  outcome: ValidationOutcome | 'failed'
  message?: string
}

// The Agent Skills spec allows exactly these six top-level frontmatter keys.
const specTopLevelKeys = new Set([
  'name',
  'description',
  'license',
  'compatibility',
  'metadata',
  'allowed-tools',
])

// Array fields Intent still emits at the top level, so they are not flagged.
const intentArrayKeys = new Set(['sources', 'requires'])

function isScalarValue(value: unknown): boolean {
  return (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  )
}

function countSkillFiles(count: number): string {
  return `${count} skill ${count === 1 ? 'file' : 'files'}`
}

function buildValidationFailure(
  errors: Array<ValidationIssue>,
  warnings: Array<string>,
): string {
  const lines = ['', `❌ Validation failed with ${errors.length} error(s):`, '']

  for (const { file, message } of errors) {
    lines.push(`  ${file}: ${message}`)
  }

  if (warnings.length > 0) {
    lines.push('', '⚠ Warnings:')
    for (const warning of warnings) {
      lines.push(`  ${warning}`)
    }
  }

  return lines.join('\n')
}

// Positive `files` entries as directory prefixes: `skills`, `./skills`,
// `skills/`, `skills/*`, `skills/**`, and `skills/**/*` all publish the whole
// directory.
function filesPrefixes(files: ReadonlyArray<string>): Array<string> {
  const prefixes: Array<string> = []
  for (const entry of files) {
    if (entry.startsWith('!')) continue
    const directory = entry
      .replace(/^\.\//, '')
      .replace(/\/(?:\*\*\/\*|\*\*|\*)?$/, '')
    prefixes.push(directory)
  }
  return prefixes
}

function covered(prefixes: ReadonlyArray<string>, directory: string): boolean {
  return prefixes.some(
    (prefix) => directory === prefix || directory.startsWith(`${prefix}/`),
  )
}

function collectPackagingWarnings(
  context: ProjectContext,
  skillsDir: string,
  skillFiles: ReadonlyArray<string>,
  fsCache: IntentFsCache,
): Array<string> {
  if (!context.packageRoot || !context.targetPackageJsonPath) return []

  // Every warning names its package.json: a workspace run reports several
  // packages, and the same text for two of them cannot be told apart.
  const manifestPath = relative(context.cwd, context.targetPackageJsonPath)
  const pkgResult = fsCache.readPackageJsonResult(context.packageRoot)
  if (!pkgResult.packageJson) {
    if (pkgResult.error) {
      const code = (pkgResult.error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return []
      return [
        `${manifestPath}: Could not parse package.json: ${errorMessage(pkgResult.error)}`,
      ]
    }
    return []
  }

  const pkgJson = pkgResult.packageJson
  const ownDevDeps = pkgJson.devDependencies
  let devDeps = isRecord(ownDevDeps) ? ownDevDeps : undefined
  if (
    !devDeps?.['@tanstack/intent'] &&
    context.workspaceRoot &&
    context.workspaceRoot !== context.packageRoot
  ) {
    const wsResult = fsCache.readPackageJsonResult(context.workspaceRoot)
    if (!wsResult.packageJson && wsResult.error) {
      const code = (wsResult.error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') {
        const rootManifestPath = join(context.workspaceRoot, 'package.json')
        return [
          `${relative(context.cwd, rootManifestPath)}: Could not parse package.json: ${errorMessage(wsResult.error)}`,
        ]
      }
    }
    if (wsResult.packageJson) {
      const rootDevDeps = wsResult.packageJson.devDependencies
      devDeps = isRecord(rootDevDeps) ? rootDevDeps : undefined
    }
  }

  const warnings: Array<string> = []

  if (ownDevDeps !== undefined && !isRecord(ownDevDeps)) {
    warnings.push('"devDependencies" must be an object')
  } else if (!devDeps?.['@tanstack/intent']) {
    warnings.push('@tanstack/intent is not in devDependencies')
  }

  const keywords = pkgJson.keywords
  if (!Array.isArray(keywords) || !keywords.includes('tanstack-intent')) {
    warnings.push('Missing "tanstack-intent" in keywords array')
  }

  const files = pkgJson.files
  if (Array.isArray(files)) {
    const packageRoot = context.packageRoot
    const entries: Array<string> = []
    for (const entry of files) {
      if (typeof entry === 'string') {
        entries.push(entry)
        continue
      }
      warnings.push(`"files" entry ${JSON.stringify(entry)} is not a string`)
    }
    const prefixes = filesPrefixes(entries)
    const skillsRoot = relative(packageRoot, skillsDir).replaceAll('\\', '/')
    // Either the whole skills directory or each skill directory (as written
    // by `intent maintainer sync`) publishes the guidance.
    if (!covered(prefixes, skillsRoot)) {
      const seen = new Set<string>()
      for (const file of skillFiles) {
        const directory = `${skillsRoot}/${relative(skillsDir, dirname(file)).replaceAll('\\', '/')}`
        if (seen.has(directory)) continue
        seen.add(directory)
        if (!covered(prefixes, directory))
          warnings.push(
            `"${directory}" is not covered by the "files" array — this skill won't be published`,
          )
      }
    }

    // In monorepos, _artifacts lives at repo root, not under packages —
    // the negation pattern is a no-op and shouldn't be added.
    if (
      !context.isMonorepo &&
      covered(prefixes, 'skills/_artifacts') &&
      !entries.includes('!skills/_artifacts') &&
      existsSync(join(packageRoot, 'skills', '_artifacts'))
    ) {
      warnings.push(
        '"!skills/_artifacts" is not in the "files" array — artifacts will be published unnecessarily',
      )
    }
  }

  return warnings.map((warning) => `${manifestPath}: ${warning}`)
}

// A Markdown file can open with a thematic break and hold another one later.
// Only a YAML mapping between the two markers is frontmatter.
function hasYamlFrontmatter(content: string): boolean {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content)
  if (!match?.[1]) return false
  const document = parseDocument(match[1])
  return document.errors.length === 0 && isMap(document.contents)
}

function findReferenceFiles(skillDir: string): Array<string> {
  const referencesDir = join(skillDir, 'references')
  if (!statSync(referencesDir, { throwIfNoEntry: false })?.isDirectory())
    return []
  return readdirSync(referencesDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) =>
      relative(skillDir, join(entry.parentPath, entry.name)).replaceAll(
        '\\',
        '/',
      ),
    )
    .sort()
}

function treeDeclaresReferences(artifactRoot: string): boolean {
  const artifactsDir = join(artifactRoot, '_artifacts')
  return (
    existsSync(artifactsDir) &&
    readdirSync(artifactsDir, { withFileTypes: true }).some(
      (entry) =>
        entry.isFile() &&
        entry.name.endsWith('skill_tree.yaml') &&
        readFileSync(join(artifactsDir, entry.name), 'utf8').includes(
          'references',
        ),
    )
  )
}

function readTreeEntries(
  context: ProjectContext,
  skillsDir: string,
  artifacts: Map<string, ReturnType<typeof readIntentArtifacts>>,
): Map<string, IntentArtifactSkill> {
  const entries = new Map<string, IntentArtifactSkill>()
  for (const [artifactRoot, root] of [
    [skillsDir, context.packageRoot ?? context.cwd],
    [context.workspaceRoot, context.workspaceRoot],
  ]) {
    if (!artifactRoot || !root) continue
    if (!artifacts.has(artifactRoot))
      artifacts.set(artifactRoot, readIntentArtifacts(artifactRoot))
    for (const entry of artifacts.get(artifactRoot)?.skills ?? []) {
      if (entry.artifactKind !== 'skill-tree' || !entry.path) continue
      entries.set(
        entry.package && !entry.path.startsWith(`${entry.package}/`)
          ? resolve(root, entry.package, entry.path)
          : resolve(root, entry.path),
        entry,
      )
    }
  }
  return entries
}

export function repairRoot(context: ProjectContext): string {
  return context.workspaceRoot ?? context.packageRoot ?? context.cwd
}

function applySetVersion(
  filePaths: Array<string>,
  version: string,
  root: string,
): void {
  const changes: Array<FileChange> = []

  for (const filePath of filePaths) {
    const path = repositoryWritePath(root, filePath)
    const content = readFileSync(path, 'utf8')
    const match = content.match(
      /^---(\r?\n)([\s\S]*?)(\r?\n)---(\r?\n?)([\s\S]*)/,
    )
    if (!match) continue

    const [
      ,
      openingLineEnding = '',
      frontmatter = '',
      closingLineEnding = '',
      afterClose = '',
      body = '',
    ] = match

    const doc = parseDocument(frontmatter)
    if (doc.errors.length > 0) continue

    doc.setIn(['metadata', 'library_version'], version)

    // The default width folds every long line, such as a description.
    const serialized = doc.toString({ lineWidth: 0 })
    let nextFrontmatter = serialized.replace(/\r?\n$/, '')
    if (openingLineEnding === '\r\n')
      nextFrontmatter = nextFrontmatter.replace(/\r?\n/g, '\r\n')
    const nextContent = `---${openingLineEnding}${nextFrontmatter}${closingLineEnding}---${afterClose}${body}`
    changes.push({ path, source: content, content: nextContent })
  }
  writeChanges(root, changes)
}

function collectAgentSkillSpecWarnings(
  fm: Record<string, unknown>,
  rel: string,
): Array<string> {
  const warnings: Array<string> = []

  if (
    fm.license !== undefined &&
    (typeof fm.license !== 'string' || fm.license.trim().length === 0)
  ) {
    warnings.push(
      `${rel}: Agent Skills spec warning: license should be a non-empty string`,
    )
  }

  if (fm.compatibility !== undefined) {
    if (
      typeof fm.compatibility !== 'string' ||
      fm.compatibility.trim().length === 0
    ) {
      warnings.push(
        `${rel}: Agent Skills spec warning: compatibility should be a non-empty string`,
      )
    } else if (fm.compatibility.length > 500) {
      warnings.push(
        `${rel}: Agent Skills spec warning: compatibility exceeds 500 characters (${fm.compatibility.length} chars)`,
      )
    }
  }

  if (
    fm['allowed-tools'] !== undefined &&
    typeof fm['allowed-tools'] !== 'string'
  ) {
    warnings.push(
      `${rel}: Agent Skills spec warning: allowed-tools should be a space-separated string`,
    )
  }

  return warnings
}

export async function runValidateCommand(
  dir?: string,
  options: ValidateCommandOptions = {},
  additionalDirs: Array<string> = [],
  exampleSummaries?: Map<string, string>,
): Promise<void> {
  // --patch is the repair command's patch, which skips full validation.
  if (options.patch) {
    if (
      options.fix ||
      options.check ||
      options.setVersion !== undefined ||
      options.githubSummary
    )
      fail(
        'Cannot combine --patch with --fix, --check, --set-version, or --github-summary',
      )
    const { runRepairCommand } = await import('./repair.js')
    await runRepairCommand(dir, { patch: true })
    return
  }

  if (options.fix && options.check) {
    fail('Cannot combine --fix and --check')
  }

  if (options.setVersion !== undefined) {
    if (options.check) {
      fail('Cannot combine --set-version and --check')
    }
    if (
      typeof options.setVersion !== 'string' ||
      options.setVersion.trim().length === 0
    ) {
      fail('--set-version requires a non-empty version value')
    }
  }

  try {
    const outcome = await runValidateCommandInternal(
      dir,
      options,
      additionalDirs,
      exampleSummaries,
    )
    if (options.githubSummary) writeGithubValidationSummary({ outcome })
  } catch (err) {
    if (options.githubSummary)
      writeGithubValidationSummary({
        outcome: 'failed',
        message: failureMessage(err),
      })
    throw err
  }
}

// The re-run after --fix or --set-version validates the same package files,
// so it starts from what the first run learned. Only SKILL.md frontmatter
// changes between the two runs.
interface ValidationCaches {
  fsCache: IntentFsCache
  blockCache: SkillBlockCache
}

async function runValidateCommandInternal(
  dir: string | undefined,
  options: ValidateCommandOptions,
  additionalDirs: Array<string>,
  exampleSummaries: Map<string, string> | undefined,
  caches: ValidationCaches = {
    fsCache: createIntentFsCache(),
    blockCache: {},
  },
): Promise<ValidationOutcome> {
  const { fsCache, blockCache } = caches
  const { findSkillFiles } = fsCache
  // Explicit directories are validated in one run, so a caller with several
  // skills roots gets every error in one report and one summary.
  const explicitDirs = [
    ...new Set([...(dir === undefined ? [] : [dir]), ...additionalDirs]),
  ].map((target) => resolveSkillsDir(target, fsCache))
  const skillsDirs = [
    ...new Set([
      ...(dir === undefined
        ? collectDefaultSkillsDirs(
            resolveProjectContext({ cwd: process.cwd(), fsCache }),
            fsCache,
          )
        : []),
      ...explicitDirs,
    ]),
  ]

  for (const skillsDir of explicitDirs) {
    if (!existsSync(skillsDir)) fail(`Skills directory not found: ${skillsDir}`)
    if (findSkillFiles(skillsDir).length === 0)
      fail(`No SKILL.md files found in ${skillsDir}`)
  }

  const errors: Array<ValidationIssue> = []
  const warnings: Array<string> = []
  const skippedBlockChecks = new Set<string>()
  const fixPlans: Array<FrontmatterFixPlan> = []
  const setVersionPaths: Array<string> = []
  let validatedCount = 0
  const validatedFiles = new Set<string>()
  const artifacts = new Map<string, ReturnType<typeof readIntentArtifacts>>()
  const treeDeclarations = new Map<string, boolean>()

  if (skillsDirs.length === 0) {
    console.log('No skills/ directory found — skipping validation.')
    return 'skipped'
  }

  for (const skillsDir of skillsDirs) {
    const skillFiles = findSkillFiles(skillsDir).filter((filePath) => {
      if (validatedFiles.has(filePath)) return false
      validatedFiles.add(filePath)
      return true
    })
    const validateContext = resolveProjectContext({
      cwd: process.cwd(),
      targetPath: skillsDir,
      fsCache,
    })

    const checkedSkills: Array<{
      file: string
      content: string
      library: string | undefined
      references: Array<{ file: string; content: string }>
    }> = []
    let treeEntries: Map<string, IntentArtifactSkill> | undefined
    const declaresReferences = [skillsDir, validateContext.workspaceRoot].some(
      (root) => {
        if (!root) return false
        let declares = treeDeclarations.get(root)
        if (declares === undefined) {
          declares = treeDeclaresReferences(root)
          treeDeclarations.set(root, declares)
        }
        return declares
      },
    )
    for (const filePath of skillFiles) {
      const rel = relative(process.cwd(), filePath)
      const content = readFileSync(filePath, 'utf8')
      const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)/)

      if (!match) {
        errors.push({ file: rel, message: 'Missing or invalid frontmatter' })
        continue
      }

      if (!match[1]) {
        errors.push({ file: rel, message: 'Missing YAML frontmatter' })
        continue
      }

      const repair = planFrontmatterRepair(filePath, content)
      for (const message of repair.problems) errors.push({ file: rel, message })
      const fm = repair.fields
      if (!fm) continue
      if (repair.change)
        fixPlans.push({ ...repair.change, file: rel, changes: repair.changes })

      // Only target files whose metadata is a mapping (or absent); a
      // non-mapping metadata scalar is rejected by the repair planner, and
      // setIn cannot safely graft a key onto it.
      if (options.setVersion !== undefined) {
        const meta = fm.metadata
        if (meta === undefined || isRecord(meta)) {
          setVersionPaths.push(filePath)
        }
      }

      // A value of another type, such as `name: true`, is present but not
      // usable, so it is reported apart from a field that is absent.
      if (fm.name === undefined || fm.name === null || fm.name === '') {
        errors.push({ file: rel, message: 'Missing required field: name' })
      } else if (typeof fm.name !== 'string') {
        errors.push({ file: rel, message: 'name must be a string' })
      }
      if (
        fm.description === undefined ||
        fm.description === null ||
        fm.description === ''
      ) {
        errors.push({
          file: rel,
          message: 'Missing required field: description',
        })
      } else if (typeof fm.description !== 'string') {
        errors.push({ file: rel, message: 'description must be a string' })
      }

      if (typeof fm.name === 'string') {
        const parentDir = basename(dirname(filePath))
        if (fm.name.length > 64) {
          errors.push({
            file: rel,
            message: `name exceeds 64 characters (${fm.name.length} chars)`,
          })
        }
        if (fm.name.includes('/')) {
          errors.push({
            file: rel,
            message: `name "${fm.name}" must be a single leaf segment matching its parent directory "${parentDir}" — the namespace is carried by the directory path, not the name`,
          })
        } else {
          if (fm.name !== parentDir) {
            errors.push({
              file: rel,
              message: `name "${fm.name}" does not match parent directory "${parentDir}"`,
            })
          }
          if (!agentSkillNamePattern.test(fm.name)) {
            errors.push({
              file: rel,
              message: `name "${fm.name}" must use only lowercase letters, numbers, and hyphens`,
            })
          }
        }
      }

      for (const [key, value] of Object.entries(fm)) {
        if (
          !specTopLevelKeys.has(key) &&
          !intentArrayKeys.has(key) &&
          isScalarValue(value)
        ) {
          errors.push({
            file: rel,
            message: `non-spec top-level key "${key}" — move client-specific scalar fields under "metadata"`,
          })
        }
      }

      if (
        isRecord(fm.metadata) &&
        Object.values(fm.metadata).some((value) => typeof value !== 'string')
      ) {
        errors.push({ file: rel, message: 'metadata values must be strings' })
      }

      if (typeof fm.description === 'string' && fm.description.length > 1024) {
        errors.push({
          file: rel,
          message: `Description exceeds 1024 character limit (${fm.description.length} chars)`,
        })
      }

      // Format characters render as nothing, so a person reading the guidance
      // cannot see the text they hide or reorder.
      const formatCharacters =
        typeof fm.description === 'string'
          ? new Set(fm.description.match(/\p{Cf}/gu))
          : new Set<string>()
      if (formatCharacters.size > 0) {
        const codePoints = [...formatCharacters].map(
          (character) =>
            `U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`,
        )
        warnings.push(
          `${rel}: description contains invisible format characters (${codePoints.join(', ')}); Intent removes them from agent guidance`,
        )
      }

      if (
        readScalarField(fm, 'type') === 'framework' &&
        !Array.isArray(fm.requires)
      ) {
        errors.push({
          file: rel,
          message: 'Framework skills must have a "requires" field',
        })
      }

      const specWarnings = collectAgentSkillSpecWarnings(fm, rel)
      warnings.push(...specWarnings)

      const skillDir = dirname(filePath)
      const skillName = basename(skillDir)
      const referenceFiles = findReferenceFiles(skillDir)
      const linked = new Set(
        referenceFiles.length
          ? skillLinks(match[2]!).map((link) => resolve(skillDir, link.path))
          : [],
      )
      const references = referenceFiles.map((reference) => {
        const referencePath = join(skillDir, reference)
        const file = relative(process.cwd(), referencePath)
        const referenceContent = readFileSync(referencePath, 'utf8')
        if (hasYamlFrontmatter(referenceContent))
          errors.push({
            file,
            message:
              'Reference files must be plain Markdown without YAML frontmatter',
          })
        if (!linked.has(referencePath))
          errors.push({
            file,
            message: `Not linked from SKILL.md — add a direct relative Markdown link such as [${basename(reference, '.md')}](${reference}) so an agent can find it`,
          })
        return { file, content: referenceContent }
      })

      const entry =
        referenceFiles.length || declaresReferences
          ? (treeEntries ??= readTreeEntries(
              validateContext,
              skillsDir,
              artifacts,
            )).get(filePath)
          : undefined
      const declared = entry?.references
      if (declared === undefined) {
        if (entry && referenceFiles.length)
          errors.push({
            file: rel,
            message: `The skill_tree.yaml entry for skill "${skillName}" must list its reference files. Add to the entry:\n${[
              'references:',
              ...referenceFiles.map((reference) => `  - ${reference}`),
            ]
              .map((line) => `      ${line}`)
              .join('\n')}`,
          })
      } else if (
        !Array.isArray(declared) ||
        declared.some((reference) => typeof reference !== 'string')
      ) {
        errors.push({
          file: rel,
          message: `The "references" value of the skill_tree.yaml entry for skill "${skillName}" must be a list of reference file paths`,
        })
      } else {
        const seen = new Set<string>()
        for (const reference of declared as Array<string>) {
          if (seen.has(reference)) {
            errors.push({
              file: rel,
              message: `Reference "${reference}" is declared more than once in skill_tree.yaml`,
            })
            continue
          }
          seen.add(reference)
          if (
            !/^references\/.+\.md$/.test(reference) ||
            reference.includes('\\') ||
            reference
              .split('/')
              .some((part) => part === '' || part === '.' || part === '..')
          ) {
            errors.push({
              file: rel,
              message: `Declared reference "${reference}" must be a references/<name>.md path inside the skill directory`,
            })
          } else if (!existsSync(join(skillDir, reference))) {
            errors.push({
              file: relative(process.cwd(), join(skillDir, reference)),
              message:
                'Declared in skill_tree.yaml but the file does not exist',
            })
          }
        }
        for (const reference of referenceFiles) {
          if (!seen.has(reference))
            errors.push({
              file: relative(process.cwd(), join(skillDir, reference)),
              message:
                'Not declared in the "references" list of its skill_tree.yaml entry',
            })
        }
      }

      checkedSkills.push({
        file: rel,
        content,
        library: readScalarField(fm, 'library'),
        references,
      })

      const lines = content.split(/\r?\n/)
      // A final newline ends the last line; it does not start another one.
      const lineCount = lines.at(-1) === '' ? lines.length - 1 : lines.length
      if (lineCount > 500) {
        errors.push({
          file: rel,
          message: `Exceeds 500 line limit (${lineCount} lines). Rewrite for conciseness: move API tables to references/, trim verbose examples, and remove content an agent already knows. Do not simply raise the limit.`,
        })
      }
    }

    // Code blocks and links are checked against the owning package's own
    // source, so a renamed export or option fails here with a skill line.
    // Links are checked for every skill; code blocks also need the owning
    // package and a library name.
    if (checkedSkills.length) {
      const packageRoot = validateContext.packageRoot
      const pkgName = packageRoot
        ? fsCache.readPackageJson(packageRoot)?.name
        : undefined
      const packageName = typeof pkgName === 'string' ? pkgName : undefined
      const byLibrary: Record<string, typeof checkedSkills> =
        Object.create(null)
      const withoutLibrary: typeof checkedSkills = []
      for (const skill of checkedSkills) {
        const library = packageRoot ? (skill.library ?? packageName) : undefined
        if (library) (byLibrary[library] ??= []).push(skill)
        else withoutLibrary.push(skill)
      }
      const groups: Array<[string | undefined, typeof checkedSkills]> =
        Object.entries(byLibrary)
      if (withoutLibrary.length) groups.push([undefined, withoutLibrary])
      // With no owning package there is no package boundary for a link to
      // leave, so only a missing target fails.
      const packageDir = packageRoot ?? parsePath(skillsDir).root
      for (const [library, skills] of groups) {
        const result = await checkSkillBlocks({
          root: process.cwd(),
          packageDir,
          library,
          skills,
          references: skills.flatMap((skill) => skill.references),
          cache: blockCache,
          fsCache,
        })
        if (exampleSummaries)
          for (const [file, summary] of summarizeSkillExamples(result, skills))
            exampleSummaries.set(resolve(process.cwd(), file), summary)
        if (result.skipped) {
          const reason = packageRoot
            ? result.skipped
            : `no package.json was found above ${relative(process.cwd(), skillsDir) || '.'}`
          skippedBlockChecks.add(reason)
        }
        for (const finding of result.findings) {
          if (finding.severity === 'error')
            errors.push({
              file: `${finding.file}:${finding.line}`,
              message: finding.message,
            })
          else
            warnings.push(`${finding.file}:${finding.line}: ${finding.message}`)
        }
      }
    }

    // In monorepos, _artifacts lives at the workspace root, not under each package's skills/ dir.
    const artifactsDir = join(skillsDir, '_artifacts')
    if (!validateContext.isMonorepo && existsSync(artifactsDir)) {
      const requiredArtifacts = [
        'domain_map.yaml',
        'skill_spec.md',
        'skill_tree.yaml',
      ]
      const artifactFiles = readdirSync(artifactsDir, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name)

      for (const requiredName of requiredArtifacts) {
        // The tree lookup above and `intent stale` read a prefixed planning
        // record such as `start_skill_tree.yaml`, so the same names satisfy
        // this check.
        const acceptsPrefix = requiredName.endsWith('.yaml')
        const present = artifactFiles.filter((name) =>
          acceptsPrefix ? name.endsWith(requiredName) : name === requiredName,
        )
        const fileNames = present.length ? present : [requiredName]

        for (const fileName of fileNames) {
          const artifactPath = join(artifactsDir, fileName)
          if (!existsSync(artifactPath)) {
            errors.push({
              file: relative(process.cwd(), artifactPath),
              message: 'Missing required artifact',
            })
            continue
          }

          const content = readFileSync(artifactPath, 'utf8')
          if (content.trim().length === 0) {
            errors.push({
              file: relative(process.cwd(), artifactPath),
              message: 'Artifact file is empty',
            })
            continue
          }

          if (fileName.endsWith('.yaml')) {
            try {
              parseYaml(content)
            } catch (err) {
              errors.push({
                file: relative(process.cwd(), artifactPath),
                message: `Invalid YAML in artifact file: ${errorMessage(err)}`,
              })
            }
          }
        }
      }
    }

    validatedCount += skillFiles.length
    if (skillFiles.length) {
      warnings.push(
        ...collectPackagingWarnings(
          validateContext,
          skillsDir,
          skillFiles,
          fsCache,
        ),
      )
    }
  }

  for (const reason of skippedBlockChecks)
    warnings.push(`Skill code blocks were not typechecked: ${reason}`)

  if (options.check) {
    for (const plan of fixPlans) {
      errors.push({
        file: plan.file,
        message: `fixable frontmatter migration pending: ${plan.changes.join('; ')}`,
      })
    }
  }

  const willSetVersion =
    options.setVersion !== undefined && setVersionPaths.length > 0
  const willFix = options.fix === true && fixPlans.length > 0

  if (willSetVersion || willFix) {
    const context = resolveProjectContext({ cwd: process.cwd(), fsCache })
    const root = repairRoot(context)
    if (willFix && willSetVersion) {
      for (const filePath of setVersionPaths)
        repositoryWritePath(root, filePath)
    }
    if (willFix) {
      const fixChanges = fixPlans.map((plan) => ({
        ...plan,
        path: repositoryWritePath(root, plan.path),
      }))
      writeChanges(root, fixChanges)
      console.log(`✅ Fixed ${countSkillFiles(fixPlans.length)}`)
    }
    if (willSetVersion) {
      applySetVersion(setVersionPaths, options.setVersion!, root)
      console.log(
        `✅ Set library_version to "${options.setVersion}" on ${countSkillFiles(setVersionPaths.length)}`,
      )
    }
    return await runValidateCommandInternal(
      dir,
      {
        ...options,
        fix: false,
        setVersion: undefined,
      },
      additionalDirs,
      exampleSummaries,
      caches,
    )
  }

  if (errors.length > 0) {
    fail(buildValidationFailure(errors, warnings))
  }

  console.log(`✅ Validated ${countSkillFiles(validatedCount)} — all passed`)
  if (warnings.length > 0) console.log()
  printWarnings(warnings)
  return 'passed'
}

function writeGithubValidationSummary({
  message,
  outcome,
}: ValidationSummary): void {
  const lines = ['### Intent skill validation', '']
  if (outcome === 'passed') {
    lines.push('Skill validation passed.', '')
  } else if (outcome === 'skipped') {
    lines.push('Skill validation skipped: no skills were found.', '')
  } else {
    lines.push(
      'Skill validation failed.',
      '',
      'Why this failed:',
      '',
      'Intent validates SKILL.md frontmatter, skill names, required fields, size limits, framework requirements, and artifact files.',
      'The command output below contains the exact file-level reasons to fix.',
      '',
      'Run locally:',
      '',
      '```bash',
      'intent maintainer validate',
      '```',
      '',
      'Command output:',
      '',
      '```text',
      message ?? 'Unknown validation error.',
      '```',
      '',
    )
  }

  appendGithubSummary(lines)
}

export function resolveSkillsDir(
  target: string,
  fsCache: IntentFsCache,
): string {
  return (
    resolveProjectContext({ cwd: process.cwd(), targetPath: target, fsCache })
      .targetSkillsDir ?? resolve(process.cwd(), target)
  )
}

export function collectDefaultSkillsDirs(
  context: ProjectContext,
  fsCache: IntentFsCache,
): Array<string> {
  const skillsDirs: Array<string> = []
  const addSkillsDir = (skillsDir: string): void => {
    if (existsSync(skillsDir) && fsCache.findSkillFiles(skillsDir).length > 0) {
      skillsDirs.push(skillsDir)
    }
  }

  if (context.workspaceRoot && context.cwd === context.workspaceRoot) {
    addSkillsDir(join(context.workspaceRoot, 'skills'))
    for (const packageDir of findWorkspacePackages(
      context.workspaceRoot,
      fsCache,
    )) {
      addSkillsDir(join(packageDir, 'skills'))
    }
    return [...new Set(skillsDirs)].sort((a, b) => a.localeCompare(b))
  }

  const skillsDir =
    context.targetSkillsDir ??
    (context.packageRoot
      ? join(context.packageRoot, 'skills')
      : resolve(context.cwd, 'skills'))
  addSkillsDir(skillsDir)
  return skillsDirs
}
