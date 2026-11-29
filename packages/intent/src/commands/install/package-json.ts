import { randomUUID } from 'node:crypto'
import {
  closeSync,
  fchmodSync,
  fsyncSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import {
  applyEdits,
  findNodeAtLocation,
  format,
  getNodeValue,
  modify,
  parse,
  parseTree,
  printParseErrorCode,
} from 'jsonc-parser'
import { isRecord } from '../../shared/guards.js'
import type { FormattingOptions, ParseError } from 'jsonc-parser'

export interface PreparedPackageSkillsUpdate {
  content: string
  packageJsonPath: string
  source: string
}

export interface PackageSkillsWriterRuntime {
  beforeReplace?: () => void
  rename?: (oldPath: string, newPath: string) => void
}

type IntentArrayKey = 'exclude' | 'skills'

function parsePackageJson(
  content: string,
  packageJsonPath: string,
): Record<string, unknown> {
  const errors: Array<ParseError> = []
  const value = parse(content, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  }) as unknown

  if (errors.length > 0) {
    throw new Error(
      `Cannot read ${packageJsonPath}: invalid JSONC (${printParseErrorCode(errors[0]!.error)} at offset ${errors[0]!.offset}).`,
    )
  }
  if (!isRecord(value)) {
    throw new Error(
      `Cannot read ${packageJsonPath}: package.json must contain an object.`,
    )
  }

  if (value.intent !== undefined && !isRecord(value.intent)) {
    throw new Error(
      `Cannot read ${packageJsonPath}: intent must contain an object.`,
    )
  }
  return value
}

function intentExclude(
  pkg: Record<string, unknown>,
  packageJsonPath: string,
): Array<string> {
  const exclude = isRecord(pkg.intent) ? (pkg.intent.exclude ?? []) : []
  if (
    !Array.isArray(exclude) ||
    exclude.some((value) => typeof value !== 'string')
  ) {
    throw new Error(
      `Cannot read ${packageJsonPath}: intent.exclude must contain an array of strings.`,
    )
  }
  return exclude
}

function formattingOptions(content: string): FormattingOptions {
  const indentation = content.match(/(?:^|\r?\n)([ \t]+)"/)?.[1] ?? '  '
  return {
    eol: content.includes('\r\n') ? '\r\n' : '\n',
    insertSpaces: !indentation.includes('\t'),
    tabSize: indentation.includes('\t') ? 1 : indentation.length,
  }
}

// The formatting option of jsonc-parser reformats the whole line that holds
// an edit, which rewrites untouched siblings on that line. Only the written
// text is formatted here, and only when its parent object spans lines, so a
// parent on one line stays on one line. An equal value is not written again.
// The callers read the result back, so an edit that was not applied fails there.
function setIntentArray(
  content: string,
  key: IntentArrayKey,
  value: Array<string>,
  formatting: FormattingOptions,
): string {
  const root = parseTree(content)
  if (!root) return content

  const current = findNodeAtLocation(root, ['intent', key])
  if (current) {
    const currentValue: unknown = getNodeValue(current)
    if (JSON.stringify(currentValue) === JSON.stringify(value)) return content
  }

  const [edit] = modify(content, ['intent', key], value, {})
  if (!edit) return content
  const edited = applyEdits(content, [edit])

  const parent = findNodeAtLocation(root, ['intent']) ?? root
  const parentText = content.slice(parent.offset, parent.offset + parent.length)
  if (!parentText.includes('\n')) return edited

  const writtenRange = { offset: edit.offset, length: edit.content.length }
  const formatEdits = format(edited, writtenRange, formatting)
  return applyEdits(edited, formatEdits)
}

function assertIntentArray(
  content: string,
  key: IntentArrayKey,
  expected: Array<string>,
  packageJsonPath: string,
): void {
  const intent = parsePackageJson(content, packageJsonPath).intent
  const written = isRecord(intent) ? intent[key] : undefined
  if (JSON.stringify(written) !== JSON.stringify(expected)) {
    throw new Error(
      `Cannot update ${packageJsonPath}: intent.${key} validation failed.`,
    )
  }
}

export function readPackageExcludes(packageJsonPath: string): Array<string> {
  const source = readFileSync(packageJsonPath, 'utf8')
  const pkg = parsePackageJson(source, packageJsonPath)
  return intentExclude(pkg, packageJsonPath)
}

export function preparePackageExcludeUpdate(
  packageJsonPath: string,
  exclude: Array<string>,
): PreparedPackageSkillsUpdate {
  const source = readFileSync(packageJsonPath, 'utf8')
  parsePackageJson(source, packageJsonPath)
  const formatting = formattingOptions(source)
  const content = setIntentArray(source, 'exclude', exclude, formatting)
  assertIntentArray(content, 'exclude', exclude, packageJsonPath)

  return { content, packageJsonPath, source }
}

export function preparePackageSkillsUpdate(
  packageJsonPath: string,
  skills: Array<string>,
  additionalExcludes: Array<string> = [],
): PreparedPackageSkillsUpdate {
  const source = readFileSync(packageJsonPath, 'utf8')
  const original = parsePackageJson(source, packageJsonPath)
  const formatting = formattingOptions(source)
  let content = setIntentArray(source, 'skills', skills, formatting)
  if (additionalExcludes.length > 0) {
    const existing = intentExclude(original, packageJsonPath)
    const exclude = [...new Set([...existing, ...additionalExcludes])]
    content = setIntentArray(content, 'exclude', exclude, formatting)
    assertIntentArray(content, 'exclude', exclude, packageJsonPath)
  }
  assertIntentArray(content, 'skills', skills, packageJsonPath)

  return { content, packageJsonPath, source }
}

export function writePreparedPackageSkillsUpdate(
  update: PreparedPackageSkillsUpdate,
  runtime: PackageSkillsWriterRuntime = {},
): 'unchanged' | 'updated' {
  if (update.content === update.source) return 'unchanged'

  // A rename onto a symbolic link replaces the link and leaves the real file
  // as it was, so the temporary file is made beside the real file and renamed
  // onto it.
  const targetPath = realpathSync(update.packageJsonPath)
  const targetDir = dirname(targetPath)
  const temporaryName = `.${basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`
  const temporaryPath = join(targetDir, temporaryName)
  const mode = statSync(targetPath).mode
  let descriptor: number | null = null

  try {
    descriptor = openSync(temporaryPath, 'wx', mode)
    writeFileSync(descriptor, update.content, 'utf8')
    fchmodSync(descriptor, mode)
    fsyncSync(descriptor)
    closeSync(descriptor)
    descriptor = null

    runtime.beforeReplace?.()
    const currentSource = readFileSync(targetPath, 'utf8')
    if (currentSource !== update.source) {
      throw new Error(
        `Cannot update ${update.packageJsonPath}: package.json changed after permission review. Run intent install again.`,
      )
    }

    ;(runtime.rename ?? renameSync)(temporaryPath, targetPath)
    return 'updated'
  } finally {
    if (descriptor !== null) closeSync(descriptor)
    try {
      unlinkSync(temporaryPath)
    } catch {}
  }
}
