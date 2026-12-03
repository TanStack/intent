import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { resolveProjectContext } from '../core/project-context.js'
import { resolveWorkspacePackages } from '../core/workspace-patterns.js'
import { createIntentFsCache } from '../discovery/fs-cache.js'
import { parseFrontmatter, readScalarField } from '../shared/frontmatter.js'
import { errorMessage, isRecord } from '../shared/guards.js'
import { isWithinOrEqual } from '../shared/paths.js'
import type TS from 'typescript'
import type * as NativeAst from 'typescript7/unstable/ast'
import type * as NativeIs from 'typescript7/unstable/ast/is'
import type * as NativeScanner from 'typescript7/unstable/ast/scanner'
import type * as NativeApi from 'typescript7/unstable/async'
import type { IntentFsCache } from '../discovery/fs-cache.js'

interface SkillBlockFinding {
  file: string
  line: number
  message: string
  severity: 'error' | 'warning'
}

interface SkillBlockCheck {
  blocks: number
  findings: Array<SkillBlockFinding>
  // Set when the code blocks could not be typechecked; links are still checked.
  skipped?: string
}

interface CodeBlock {
  file: string
  line: number
  code: string
  // Virtual file extension: a plain ts block must not parse as JSX, or a
  // generic arrow like <T>(x: T) => x reads as an unclosed element.
  extension: 'ts' | 'tsx' | 'js' | 'jsx'
  expectError?: Array<string>
}

interface CodeFence {
  start: number
  // The closing fence line, or the first line after an unclosed fence.
  end: number
  closed: boolean
  language: string
  properties: Array<string>
  code: string
}

// Leading spaces, a bullet or an ordered marker, and the spaces before the
// item's text. `* * *` and `- - -` are thematic breaks, not items.
const listItemMarker = /^( *)(?!(?:[-*] *){3,}$)([-+*]|\d{1,9}[.)])( +|$)/

// Scan whole fences before selecting languages: a Markdown example can contain
// shorter fences, closing fences may be longer, and EOF also closes a fence.
function codeFences(content: string): Array<CodeFence> {
  const lines = content.split(/\r?\n/)
  const fences: Array<CodeFence> = []
  // Text columns of the list items that are still open, outermost first.
  const itemColumns: Array<number> = []
  for (let start = 0; start < lines.length; start++) {
    const line = lines[start]!
    if (line.trim() === '') continue
    const indent = line.search(/[^ ]/)
    // A line indented less than an item's text is not part of that item.
    while ((itemColumns.at(-1) ?? 0) > indent) itemColumns.pop()
    const itemColumn = itemColumns.at(-1) ?? 0
    // Indented by more than 3 spaces from its container, a line is code or
    // paragraph text: it starts no list item and opens no fence.
    if (indent - itemColumn > 3) continue

    const item = listItemMarker.exec(line)
    // A fence may open on the line of its list marker (`- ~~~ts`); the text
    // after the marker is then read as a line of its own.
    let textColumn = 0
    if (item) {
      const padding = item[3]!.length
      const hasText = item[0].length < line.length
      const textOffset = hasText && padding <= 4 ? padding : 1
      textColumn = item[1]!.length + item[2]!.length + textOffset
      itemColumns.push(textColumn)
      if (!hasText) continue
    }
    const openItemColumn = itemColumns.at(-1) ?? 0

    const fenceText = line.slice(textColumn)
    const opening = /^ *((?:> *)*>)?( *)(`{3,}|~{3,})(.*)$/.exec(fenceText)
    if (!opening || (opening[3]![0] === '`' && opening[4]!.includes('`')))
      continue
    const fenceLineIndent = textColumn + fenceText.search(/[^ ]/)
    if (fenceLineIndent - openItemColumn > 3) continue
    const quoteDepth = (opening[1] ?? '').replaceAll(/[^>]/g, '').length
    const quoted = quoteDepth > 0
    if (quoted && opening[2]!.length > 4) continue
    // One space after a `>` belongs to the blockquote marker, not the indent.
    const fenceIndent = quoted
      ? Math.max(0, opening[2]!.length - 1)
      : fenceLineIndent
    const marker = opening[3]!
    // A quoted fence ends where its quote or its list item ends; the item's
    // text column is part of every line in it.
    const containerColumn = quoted ? 0 : openItemColumn
    const quotes = `(?: *>){${quoteDepth}}`
    const insideContainer = new RegExp(
      quoted
        ? `^ {${openItemColumn}}${quotes}`
        : `^(?: {${containerColumn}}|\\s*$)`,
    )
    const dedent = new RegExp(
      `^${quotes}${quoted ? ' ?' : ''} {0,${fenceIndent}}`,
    )
    const closingIndent = quoted ? 4 : containerColumn + 3
    const closingFence = new RegExp(
      `^${quotes} {0,${closingIndent}}(\`{3,}|~{3,})[ \\t]*$`,
    )
    let end = start + 1
    let closed = false
    for (; end < lines.length; end++) {
      // A fence ends with its blockquote or list item, closed or not.
      if (!insideContainer.test(lines[end]!)) break
      const closing = closingFence.exec(lines[end]!)
      if (
        closing &&
        closing[1]![0] === marker[0] &&
        closing[1]!.length >= marker.length
      ) {
        closed = true
        break
      }
    }
    const [language, ...properties] = opening[4]!.trim().split(/\s+/)
    fences.push({
      start,
      end,
      closed,
      language: language!.toLowerCase(),
      properties,
      code: lines
        .slice(start + 1, end)
        .map((bodyLine) => bodyLine.replace(dedent, ''))
        .join('\n'),
    })
    // The line after an unclosed fence is not part of it and is scanned next.
    start = closed ? end : end - 1
  }
  return fences
}
const checkedLanguages = new Set([
  'ts',
  'tsx',
  'typescript',
  'js',
  'jsx',
  'javascript',
])
// Link text may hold escaped brackets and one level of paired brackets. A
// destination is either <...>, which may contain spaces, or a bare path whose
// own parentheses pair up. A title in double quotes, single quotes, or
// parentheses may follow it, and blanks may surround the whole. Only the
// opening bracket is consumed, so an image inside the text is read too.
const markdownLink =
  /\[(?=(?:\\[\s\S]|[^\\[\]]|\[(?:\\[\s\S]|[^\\[\]])*\])*\]\(\s*(?:<([^>]*)>|((?:[^()\s\\]|\\.|\((?:[^()\s\\]|\\.)*\))+))(?:\s+(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\((?:\\[\s\S]|[^()\\])*\)))?\s*\))/g

// Backtick runs of equal length with code between them. A code span cannot
// run past its block, so it stops at a blank line, a list item, a heading, or
// a block quote. A backtick after an odd run of backslashes is literal text.
const codeSpan =
  /(?<!`)(?<!(?<!\\)(?:\\\\)*\\)(`+)(?!`)(?:(?!\n[ \t]*(?:\n|$|[-+*][ \t]|\d{1,9}[.)][ \t]|#{1,6}[ \t]|>))[\s\S])*?(?<!`)\1(?!`)/g

// A link path is percent-encoded (`my%20notes.md` names `my notes.md`). A
// path with a malformed escape (`100%.md`) names the file as written.
function decodeLinkPath(path: string): string {
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

// Diagnostics that a deliberately partial example produces: names, modules,
// and globals the snippet leaves out. Everything else describes the library
// contract or a genuinely broken example.
const partialSnippetCodes = new Set([
  1375, 2304, 2318, 2503, 2552, 2580, 2581, 2582, 2583, 2584, 2591, 2592, 2593,
  2602, 2686, 2688, 7006, 7026, 7031, 17004, 18004,
])
const missingModuleCodes = new Set([2307, 2792])

// In tsconfig form, so both compiler APIs check examples with the same options.
const exampleCompilerOptions = {
  noEmit: true,
  strict: false,
  // Router and other conditional APIs require null and undefined to stay
  // distinct. Partial examples still tolerate omitted names and implicit any.
  strictNullChecks: true,
  skipLibCheck: true,
  allowJs: true,
  checkJs: true,
  resolveJsonModule: true,
  esModuleInterop: true,
  allowSyntheticDefaultImports: true,
  target: 'esnext',
  module: 'esnext',
  // Each fence is a standalone example, even when it has no imports.
  moduleDetection: 'force',
  moduleResolution: 'bundler',
  jsx: 'preserve',
  lib: ['esnext', 'dom'],
  types: [],
}

// TypeScript 7 publishes its compiler API only under these unstable entries.
interface NativeTypeScript {
  api: typeof NativeApi
  ast: typeof NativeAst
  is: typeof NativeIs
  scanner: typeof NativeScanner
}
type NativeProject = NonNullable<ReturnType<NativeApi.Snapshot['getProject']>>
type NativeDiagnostic = Awaited<
  ReturnType<NativeProject['program']['getSemanticDiagnostics']>
>[number]

function loadTypeScript(root: string): typeof TS | null {
  for (const from of [join(root, 'package.json'), import.meta.url]) {
    const load = createRequire(from)
    const ts = loadInstalled(load, 'typescript')
    if (!ts) continue
    if (hasCompilerApi(ts)) return ts
    // TypeScript 7 exports no compiler API. Its documented side-by-side
    // package keeps the TypeScript 6 API installed next to it.
    return loadInstalled(load, '@typescript/typescript6') ?? ts
  }
  return null
}

// Null when the package cannot be resolved from here. A package that resolves
// and then fails to load is a broken install, which must not read as absent.
function loadInstalled(load: NodeJS.Require, name: string): typeof TS | null {
  let entry: string
  try {
    entry = load.resolve(name)
  } catch (error) {
    const notInstalled =
      error instanceof Error &&
      'code' in error &&
      error.code === 'MODULE_NOT_FOUND'
    if (notInstalled) return null
    throw error
  }
  try {
    return load(entry) as typeof TS
  } catch (error) {
    throw new Error(
      `Cannot load ${name} from ${entry}: ${errorMessage(error)}`,
      { cause: error },
    )
  }
}

// A version check is not enough: TypeScript 7 passes the 5.0 minimum but its
// package root exports only version fields, not the compiler API.
const hasCompilerApi = (ts: typeof TS) => typeof ts.createProgram === 'function'

// ES modules, imported by resolved path: the repository's copy, then Intent's.
async function loadNativeTypeScript(
  root: string,
): Promise<NativeTypeScript | null> {
  for (const from of [join(root, 'package.json'), import.meta.url]) {
    const load = createRequire(from)
    const entry = (name: string) =>
      import(pathToFileURL(load.resolve(`typescript/unstable/${name}`)).href)
    try {
      return {
        api: await entry('async'),
        ast: await entry('ast'),
        is: await entry('ast/is'),
        scanner: await entry('ast/scanner'),
      }
    } catch {}
  }
  return null
}

type OpenNativeProject = (
  sources: Map<string, string>,
  compilerOptions: Record<string, unknown>,
) => Promise<NativeProject>

interface NativeCompiler {
  open: OpenNativeProject
  close: () => Promise<void>
}

// TypeScript 7 compiles in a separate process. Examples reach it as virtual
// files listed by a virtual project configuration, so nothing is written.
function startNativeCompiler(
  native: NativeTypeScript,
  root: string,
  virtualDir: string,
): NativeCompiler {
  const files = new Map<string, string>()
  let projects = 0
  let previousConfig: string | undefined
  const api = new native.api.API({
    cwd: root,
    // Answers for virtual paths; undefined falls back to the real file system
    // for library sources and node_modules. The virtual directory is not on
    // disk, so it and its parents are reported as existing. Paths are keyed
    // with forward slashes whatever separator the compiler process uses.
    fs: {
      readFile: (path) => files.get(slash(path)),
      fileExists: (path) => files.has(slash(path)) || undefined,
      directoryExists: (path) =>
        `${virtualDir}/`.startsWith(`${slash(path)}/`) || undefined,
    },
  })
  const open: OpenNativeProject = async (sources, compilerOptions) => {
    // A new configuration per call opens a new project that lists only
    // this call's files, whatever the compiler process kept from earlier.
    const first = projects === 0
    const config = `${virtualDir}/tsconfig-${projects++}.json`
    // Open projects stay loaded until closed and slow every later update, so
    // a project stays valid only until the next call opens another.
    const closeProjects = previousConfig ? [previousConfig] : undefined
    previousConfig = config
    for (const [path, code] of sources) files.set(path, code)
    files.set(
      config,
      JSON.stringify({ compilerOptions, files: [...sources.keys()] }),
    )
    // Spawn tsgo from the parent directory so Windows does not lock root
    // while the child process closes its stdio pipe after api.close().
    const cwd = process.cwd()
    if (first) process.chdir(dirname(root))
    let snapshot: NativeApi.Snapshot
    try {
      snapshot = await api.updateSnapshot({
        openProjects: [config],
        closeProjects,
      })
    } finally {
      if (first) process.chdir(cwd)
    }
    const project = snapshot.getProject(config)
    if (!project) throw new Error(`could not open ${config}`)
    return project
  }
  return { open, close: () => api.close() }
}

async function withNativeCompiler<T>(
  native: NativeTypeScript,
  root: string,
  virtualDir: string,
  run: (open: OpenNativeProject) => Promise<T>,
): Promise<T> {
  const compiler = startNativeCompiler(native, root, virtualDir)
  try {
    return await run(compiler.open)
  } finally {
    await compiler.close()
  }
}

// The same text as flattenDiagnosticMessageText(messageText, ' ') in the
// TypeScript 6 API.
function nativeMessage(diagnostic: NativeDiagnostic, indent = 0): string {
  return [
    `${indent ? ` ${'  '.repeat(indent)}` : ''}${diagnostic.text}`,
    ...(diagnostic.messageChain ?? []).map((next) =>
      nativeMessage(next, indent + 1),
    ),
  ].join('')
}

function extractCodeBlocks(
  file: string,
  fences: Array<CodeFence>,
): Array<CodeBlock> {
  const blocks: Array<CodeBlock> = []
  for (const fence of fences) {
    const language = fence.language
    if (!checkedLanguages.has(language)) continue
    if (fence.properties.includes('no-check')) continue
    const expectError = fence.properties
      .map((property) =>
        /^expect-error(?:="?(TS\d+(?:,TS\d+)*)"?)?$/.exec(property),
      )
      .find(Boolean)
    const line = fence.start + 2
    const extension =
      language === 'tsx' || language === 'jsx'
        ? language
        : language.startsWith('j')
          ? 'js'
          : 'ts'
    const block: CodeBlock = { file, line, code: fence.code, extension }
    if (expectError) block.expectError = expectError[1]?.split(',') ?? []
    blocks.push(block)
  }
  return blocks
}

// Parsing for example repair suggestions, from either compiler API.
interface ExampleParser {
  // Full start of each top-level statement, including leading comments.
  statements: (filename: string, code: string) => Promise<Array<number>>
  comments: (
    code: string,
    position: number,
  ) => ReadonlyArray<{ pos: number; end: number }>
  // True when every one of the codes parses.
  parses: (filename: string, codes: Array<string>) => Promise<boolean>
}

function typeScriptParser(ts: typeof TS): ExampleParser {
  return {
    statements: (filename, code) =>
      Promise.resolve(
        ts
          .createSourceFile(filename, code, ts.ScriptTarget.Latest, true)
          .statements.map((statement) => statement.pos),
      ),
    comments: (code, position) =>
      ts.getLeadingCommentRanges(code, position) ?? [],
    parses: (filename, codes) =>
      Promise.resolve(
        codes.every(
          (code) =>
            !(
              ts.transpileModule(code, {
                fileName: filename,
                reportDiagnostics: true,
                compilerOptions: {
                  target: ts.ScriptTarget.ESNext,
                  module: ts.ModuleKind.ESNext,
                  jsx: ts.JsxEmit.Preserve,
                },
              }).diagnostics ?? []
            ).some(
              (diagnostic) =>
                diagnostic.category === ts.DiagnosticCategory.Error,
            ),
        ),
      ),
  }
}

function nativeParser(
  native: NativeTypeScript,
  virtualDir: string,
  open: OpenNativeProject,
): ExampleParser {
  let files = 0
  const program = async (filename: string, codes: Array<string>) => {
    // A new name per parse, so no parse depends on whether the compiler
    // process re-reads a path it has already read. The filename keeps the
    // extension, which decides whether the code parses as JSX.
    const paths = codes.map(() => `${virtualDir}/${files++}-${filename}`)
    const sources = new Map(paths.map((path, index) => [path, codes[index]!]))
    const project = await open(sources, exampleCompilerOptions)
    return { paths, program: project.program }
  }
  return {
    statements: async (filename, code) => {
      const { paths, program: parsed } = await program(filename, [code])
      const path = paths[0]!
      const source = await parsed.getSourceFile(path)
      if (!source) throw new Error(`could not read ${path}`)
      return source.statements.map((statement) => statement.pos)
    },
    comments: (code, position) =>
      native.scanner.getLeadingCommentRanges(code, position) ?? [],
    // One project holds every code, so the compiler process loads once.
    parses: async (filename, codes) => {
      const { paths, program: parsed } = await program(filename, codes)
      for (const path of paths) {
        const diagnostics = await parsed.getSyntacticDiagnostics(path)
        if (
          diagnostics.some(
            (diagnostic) =>
              diagnostic.category === native.api.DiagnosticCategory.Error,
          )
        )
          return false
      }
      return true
    },
  }
}

interface ExampleRepairPlan {
  content: string
  suggestions: Array<{ line: number; message: string }>
  skipped?: string
}

interface NativeRepairSession {
  compiler: NativeCompiler
  parser: ExampleParser
  version: string
}

export interface ExampleRepairs {
  plan: (content: string) => Promise<ExampleRepairPlan>
  // Resolves to a problem message when the compiler fails to close; the
  // native API is unstable, so a failed close never stops a repair run.
  close: () => Promise<string | undefined>
}

// These are suggestions for review, not automatic fixes: BEFORE/AFTER can
// describe sequential work as well as alternative implementations.
// TypeScript 7 starts its compiler process on the first file that needs it
// and keeps it for the rest, so a run pays for one process, not one per file.
export function createExampleRepairs(root: string): ExampleRepairs {
  let session: NativeRepairSession | undefined

  async function close(): Promise<string | undefined> {
    const ended = session
    session = undefined
    if (!ended) return undefined
    try {
      await ended.compiler.close()
      return undefined
    } catch (error) {
      return `TypeScript ${ended.version} could not close its compiler: ${errorMessage(error)}`
    }
  }

  async function plan(content: string): Promise<ExampleRepairPlan> {
    const lines = content.split(/(?<=\n)/)
    const fences = codeFences(content)
      .reverse()
      .filter(
        (fence) =>
          checkedLanguages.has(fence.language) &&
          fence.closed &&
          /^\s*\/\/\s*BEFORE\b/i.test(fence.code) &&
          /\/\/\s*AFTER\b/i.test(fence.code),
      )
    if (!fences.length) return { content, suggestions: [] }
    const skip = (skipped: string) => ({ content, suggestions: [], skipped })
    const ts = loadTypeScript(root)
    if (!ts || Number(ts.versionMajorMinor.split('.')[0]) < 5)
      return skip(
        'TypeScript 5.0 or newer is required to suggest example repairs.',
      )
    if (hasCompilerApi(ts))
      return splitExamples(lines, fences, typeScriptParser(ts))
    // TypeScript 7 without @typescript/typescript6 beside it.
    const native = await loadNativeTypeScript(root)
    if (!native)
      return skip(
        `TypeScript ${ts.version} has no compiler API that Intent can use; install @typescript/typescript6 beside it to suggest example repairs.`,
      )
    const virtualDir = slash(join(root, '.intent', 'skill-examples'))
    // The native API is unstable, so a failure reports the skipped suggestions
    // instead of stopping the repair command. The next file starts a new
    // compiler process rather than reusing one that failed.
    try {
      if (!session) {
        const compiler = startNativeCompiler(native, root, virtualDir)
        session = {
          compiler,
          parser: nativeParser(native, virtualDir, compiler.open),
          version: ts.version,
        }
      }
      return await splitExamples(lines, fences, session.parser)
    } catch (error) {
      // The parse failure is the reason; a failed close is reported with it.
      const parseFailure = `TypeScript ${ts.version} could not parse the examples: ${errorMessage(error)}`
      const closeFailure = await close()
      return skip(
        closeFailure ? `${parseFailure}; ${closeFailure}` : parseFailure,
      )
    }
  }

  return { plan, close }
}

async function splitExamples(
  lines: Array<string>,
  fences: ReturnType<typeof codeFences>,
  parser: ExampleParser,
) {
  const suggestions: Array<{ line: number; message: string }> = []
  for (const fence of fences) {
    const extension =
      fence.language === 'tsx' || fence.language === 'jsx'
        ? fence.language
        : fence.language.startsWith('j')
          ? 'js'
          : 'ts'
    const filename = `example.${extension}`
    const markers = (await parser.statements(filename, fence.code)).flatMap(
      (position) =>
        parser.comments(fence.code, position).flatMap((comment) => {
          const label = /^\/\/\s*(BEFORE|AFTER)\b[^\n]*$/i.exec(
            fence.code.slice(comment.pos, comment.end),
          )
          const lineStart = fence.code.lastIndexOf('\n', comment.pos - 1) + 1
          return label && !fence.code.slice(lineStart, comment.pos).trim()
            ? [{ label: label[1]!.toUpperCase(), pos: lineStart }]
            : []
        }),
    )
    if (
      markers.length !== 2 ||
      markers[0]!.label !== 'BEFORE' ||
      markers[1]!.label !== 'AFTER' ||
      fence.code.slice(0, markers[0]!.pos).trim()
    )
      continue
    const split = markers[1]!.pos
    const halves = [fence.code.slice(0, split), fence.code.slice(split)]
    if (!(await parser.parses(filename, halves))) continue
    const at =
      fence.start + 1 + fence.code.slice(0, split).split('\n').length - 1
    const eol = lines[fence.start]!.endsWith('\r\n') ? '\r\n' : '\n'
    const closing = lines[fence.end]!.replace(/\r?\n$/, '')
    // A blank line ends a blockquote, so the gap between the two fences
    // carries the opener's quote marks.
    const quotePrefix = /^ *(?:> ?)*>/.exec(lines[fence.start]!)?.[0] ?? ''
    const separator = `${quotePrefix}${eol}`
    lines.splice(at, 0, `${closing}${eol}${separator}${lines[fence.start]}`)
    suggestions.unshift({
      line: at + 1,
      message:
        'Review splitting the labeled BEFORE/AFTER alternatives into separate code fences.',
    })
  }
  return { content: lines.join(''), suggestions }
}

export function skillLinks(
  content: string,
  fences = codeFences(content),
): Array<{ target: string; path: string; line: number }> {
  const links: Array<{ target: string; path: string; line: number }> = []
  // Blank out fenced examples, keeping newlines so line numbers still match.
  const lines = content.split(/\r?\n/)
  for (const fence of fences) {
    const afterFence = fence.closed ? fence.end + 1 : fence.end
    for (let index = fence.start; index < afterFence; index++) lines[index] = ''
  }
  const unfenced = lines.join('\n')
  // Text in a code span is code, not a link. Spaces of the same length keep
  // each later link on its line.
  const prose = unfenced.replace(codeSpan, (span) =>
    span.replace(/[^\n]/g, ' '),
  )
  let line = 1
  let scanned = 0
  for (const match of prose.matchAll(markdownLink)) {
    for (; scanned < match.index; scanned++)
      if (prose.charCodeAt(scanned) === 10) line++
    const target = match[1] ?? match[2]!
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('#')) continue
    const encodedPath = target.replace(/[#?].*$/, '')
    if (!encodedPath) continue
    const path = decodeLinkPath(encodedPath)
    links.push({ target, path, line })
  }
  return links
}

function checkSkillLinks(
  root: string,
  packageDir: string,
  file: string,
  content: string,
  fences: Array<CodeFence>,
): Array<SkillBlockFinding> {
  const findings: Array<SkillBlockFinding> = []
  const absolute = resolve(root, file)
  for (const { target, path, line } of skillLinks(content, fences)) {
    const resolved = resolve(dirname(absolute), path)
    const outside = !isWithinOrEqual(resolved, packageDir)
    if (outside || !existsSync(resolved))
      findings.push({
        file,
        line,
        message: outside
          ? `Link target is outside the package: ${target}`
          : `Link target not found: ${target}`,
        severity: 'error',
      })
  }
  return findings
}

// The entry the manifest declares for the library's public types.
function declaredEntry(manifest: Record<string, unknown>): string | undefined {
  const exportsRoot = isRecord(manifest.exports)
    ? (manifest.exports['.'] ?? manifest.exports)
    : manifest.exports
  return [
    manifest.types,
    manifest.typings,
    isRecord(exportsRoot) ? exportsRoot.types : undefined,
    isRecord(exportsRoot) && isRecord(exportsRoot.import)
      ? exportsRoot.import.types
      : undefined,
    isRecord(exportsRoot) && isRecord(exportsRoot.require)
      ? exportsRoot.require.types
      : undefined,
    typeof exportsRoot === 'string' ? exportsRoot : undefined,
    isRecord(exportsRoot) ? exportsRoot.import : undefined,
    isRecord(exportsRoot) ? exportsRoot.require : undefined,
    isRecord(exportsRoot) ? exportsRoot.default : undefined,
    manifest.module,
    manifest.main,
  ].find((value): value is string => typeof value === 'string')
}

// The file that declares the library's public types. A declared entry that
// Git tracks is hand-written and used as-is; a missing or ignored one is
// build output, so the matching source file stands in for it. When Git cannot
// answer, a declared entry that exists is used as-is.
function libraryEntry(
  packageDir: string,
  manifest: Record<string, unknown>,
): string | null {
  const declared = declaredEntry(manifest)
  const candidates: Array<string> = []
  if (declared) {
    const path = resolve(packageDir, declared)
    if (existsSync(path) && !isUntracked(packageDir, path)) return path
    const name = declared
      .split('/')
      .at(-1)!
      .replace(/\.d\.(c|m)?ts$/, '')
      .replace(/\.(c|m)?[jt]sx?$/, '')
    candidates.push(
      `src/${name}.ts`,
      `src/${name}.tsx`,
      `src/${name}.d.ts`,
      `src/${name}.d.cts`,
      `src/${name}.d.mts`,
      `src/${name}.js`,
      `src/${name}.jsx`,
      `src/${name}.mjs`,
      `src/${name}.cjs`,
    )
  }
  candidates.push(
    'src/index.ts',
    'src/index.tsx',
    'index.ts',
    'index.d.ts',
    'src/index.js',
    'src/index.jsx',
    'src/index.mjs',
    'src/index.cjs',
    'index.js',
    'index.jsx',
    'index.mjs',
    'index.cjs',
  )
  for (const candidate of candidates) {
    const path = resolve(packageDir, candidate)
    if (existsSync(path)) return path
  }
  return null
}

// The entry costs a Git process, and the workspace map and the package under
// check both ask for it, so each package directory answers once per run.
function cachedLibraryEntry(
  packageDir: string,
  manifest: Record<string, unknown>,
  cache: SkillBlockCache,
): string | null {
  const entries = (cache.libraryEntries ??= new Map())
  const known = entries.get(packageDir)
  if (known !== undefined) return known
  const entry = libraryEntry(packageDir, manifest)
  entries.set(packageDir, entry)
  return entry
}

// Every workspace package mapped to its own entry, so an example that imports
// a sibling package (an adapter, a framework binding) is checked against it
// instead of silently resolving to nothing. The workspace is the one that
// owns the package, whatever directory the command runs from.
function workspacePaths(
  packageDir: string,
  fsCache: IntentFsCache,
  cache: SkillBlockCache,
): WorkspacePaths {
  const context = resolveProjectContext({ cwd: packageDir, fsCache })
  const workspaceRoot = context.workspaceRoot ?? packageDir
  if (cache.workspacePaths?.root === workspaceRoot) return cache.workspacePaths
  const paths: Record<string, Array<string>> = {}
  for (const dir of resolveWorkspacePackages(
    workspaceRoot,
    context.workspacePatterns,
  )) {
    const manifest = fsCache.readPackageJson(dir)
    if (!manifest || typeof manifest.name !== 'string') continue
    const { name } = manifest
    const entry = cachedLibraryEntry(dir, manifest, cache)
    if (!entry) continue
    paths[name] = [slash(entry)]
    paths[`${name}/*`] = [
      slash(join(dirname(entry), '*')),
      slash(join(dir, '*')),
    ]
  }
  return { root: workspaceRoot, paths }
}

// True only when Git answers that it does not track the path. Without Git, or
// outside a checkout, there is no answer: that failure must not turn a
// hand-written entry into build output.
function isUntracked(packageDir: string, path: string): boolean {
  try {
    execFileSync(
      'git',
      ['-c', 'core.fsmonitor=false', 'ls-files', '--error-unmatch', '--', path],
      { cwd: packageDir, stdio: 'ignore' },
    )
    return false
  } catch (error) {
    // `git ls-files --error-unmatch` exits with 1 for a path it does not track.
    return error instanceof Error && 'status' in error && error.status === 1
  }
}

// TypeScript normalizes every path it hands back to forward slashes, so the
// virtual files and path mappings are keyed the same way on Windows.
const slash = (path: string) => path.replace(/\\/g, '/')

interface WorkspacePaths {
  root: string
  paths: Record<string, Array<string>>
}

export interface SkillBlockCache {
  workspacePaths?: WorkspacePaths
  libraryEntries?: Map<string, string | null>
  // A source file belongs to the compiler that parsed it: another version
  // cannot read it.
  sourceFiles?: WeakMap<typeof TS, Map<string, TS.SourceFile>>
}

interface SkillBlockCheckOptions {
  root: string
  packageDir: string
  // Without a library name only the links are checked.
  library?: string
  skills: Array<{ file: string; content: string }>
  references?: Array<{ file: string; content: string }>
  cache?: SkillBlockCache
  fsCache?: IntentFsCache
}

export async function checkSkillBlocks(
  options: SkillBlockCheckOptions,
  ts?: typeof TS | null,
): Promise<SkillBlockCheck> {
  const {
    root,
    packageDir,
    library,
    cache = {},
    fsCache = createIntentFsCache(),
  } = options
  const findings: Array<SkillBlockFinding> = []
  const blocks: Array<CodeBlock> = []
  for (const skill of options.skills) {
    const fences = codeFences(skill.content)
    findings.push(
      ...checkSkillLinks(root, packageDir, skill.file, skill.content, fences),
    )
    blocks.push(...extractCodeBlocks(skill.file, fences))
  }
  for (const reference of options.references ?? [])
    blocks.push(
      ...extractCodeBlocks(reference.file, codeFences(reference.content)),
    )
  const result = (skipped?: string): SkillBlockCheck => ({
    blocks: blocks.length,
    findings,
    skipped,
  })
  if (blocks.length === 0) return result()
  if (!library)
    return result(
      'no library name is known: set "name" in package.json or metadata.library in the skill',
    )
  // Prose and link validation do not need the TypeScript runtime. TypeScript
  // and sibling packages resolve from the package that owns the skills, so the
  // result does not depend on the directory the command runs from.
  if (ts === undefined) ts = loadTypeScript(packageDir)
  if (!ts) return result('TypeScript is not installed in this repository')
  if (Number(ts.versionMajorMinor.split('.')[0]) < 5)
    return result(
      `TypeScript ${ts.version} is installed; 5.0 or newer is required`,
    )
  // TypeScript 7 without @typescript/typescript6 beside it.
  const native = hasCompilerApi(ts)
    ? null
    : await loadNativeTypeScript(packageDir)
  if (!hasCompilerApi(ts) && !native)
    return result(
      `TypeScript ${ts.version} has no compiler API that Intent can use; install @typescript/typescript6 beside it`,
    )
  const manifest = fsCache.readPackageJson(packageDir) ?? {}
  const entry = cachedLibraryEntry(packageDir, manifest, cache)
  const ownsLibrary = manifest.name === library
  if (ownsLibrary && !entry)
    return result(
      `no type entry found for ${library} in ${relative(root, packageDir) || '.'}`,
    )

  const virtualDir = slash(join(root, '.intent', 'skill-examples'))
  const virtual = new Map<string, CodeBlock>()
  blocks.forEach((block, index) =>
    virtual.set(`${virtualDir}/block-${index}.${block.extension}`, block),
  )
  const workspace = workspacePaths(packageDir, fsCache, cache)
  cache.workspacePaths = workspace
  const compilerOptions = {
    ...exampleCompilerOptions,
    paths: {
      ...workspace.paths,
      // A skill documenting another package (metadata.library) resolves that
      // package through the workspace or node_modules, not this package's entry.
      ...(ownsLibrary
        ? {
            [library]: [slash(entry!)],
            [`${library}/*`]: [
              slash(join(dirname(entry!), '*')),
              slash(join(packageDir, '*')),
            ],
          }
        : {}),
    },
  }
  const fromLibrary = (specifier: string) =>
    specifier === library || specifier.startsWith(`${library}/`)

  if (native) {
    // The native API is unstable, so a failure reports the skipped checks
    // instead of stopping validation.
    try {
      findings.push(
        ...(await checkNativeBlocks(
          native,
          root,
          virtualDir,
          virtual,
          compilerOptions,
          fromLibrary,
        )),
      )
    } catch (error) {
      return result(
        `TypeScript ${ts.version} could not check the examples: ${errorMessage(error)}`,
      )
    }
    return result()
  }

  const parsedOptions = ts.convertCompilerOptionsFromJson(
    compilerOptions,
    root,
  ).options
  const host = ts.createCompilerHost(parsedOptions, true)
  const readFile = host.readFile.bind(host)
  const fileExists = host.fileExists.bind(host)
  host.fileExists = (path) => virtual.has(path) || fileExists(path)
  host.readFile = (path) => virtual.get(path)?.code ?? readFile(path)
  const compilerSourceFiles = (cache.sourceFiles ??= new WeakMap())
  const sourceFiles = compilerSourceFiles.get(ts) ?? new Map()
  compilerSourceFiles.set(ts, sourceFiles)
  host.getSourceFile = (path, languageVersion) => {
    const block = virtual.get(path)
    if (!block && sourceFiles.has(path)) return sourceFiles.get(path)
    const code = block?.code ?? readFile(path)
    if (code === undefined) return undefined
    const source = ts.createSourceFile(path, code, languageVersion, true)
    if (!block) sourceFiles.set(path, source)
    return source
  }
  const program = ts.createProgram([...virtual.keys()], parsedOptions, host)
  const checker = program.getTypeChecker()

  for (const [path, block] of virtual) {
    const source = program.getSourceFile(path)
    if (!source) continue
    const found: Array<SkillBlockFinding> = []
    const at = (position: number) =>
      block.line + source.getLineAndCharacterOfPosition(position).line
    for (const diagnostic of [
      ...program.getSyntacticDiagnostics(source),
      ...program.getSemanticDiagnostics(source),
    ]) {
      const finding = diagnosticFinding(
        block,
        diagnostic.start === undefined ? block.line : at(diagnostic.start),
        diagnostic.code,
        ts.flattenDiagnosticMessageText(diagnostic.messageText, ' '),
        fromLibrary,
      )
      if (finding) found.push(finding)
    }
    for (const statement of source.statements) {
      if (
        !ts.isImportDeclaration(statement) ||
        !ts.isStringLiteral(statement.moduleSpecifier) ||
        !fromLibrary(statement.moduleSpecifier.text)
      )
        continue
      const bindings = statement.importClause?.namedBindings
      if (!bindings || !ts.isNamedImports(bindings)) continue
      for (const element of bindings.elements) {
        let symbol = checker.getSymbolAtLocation(element.name)
        if (symbol && symbol.flags & ts.SymbolFlags.Alias)
          symbol = checker.getAliasedSymbol(symbol)
        const tag = symbol
          ?.getJsDocTags(checker)
          .find((entry) => entry.name === 'deprecated')
        if (tag)
          found.push(
            deprecationFinding(
              block,
              at(element.getStart(source)),
              element.name.text,
              ts.displayPartsToString(tag.text),
            ),
          )
      }
    }
    findings.push(...expectedFindings(block, found))
  }
  return result()
}

function checkNativeBlocks(
  native: NativeTypeScript,
  root: string,
  virtualDir: string,
  virtual: Map<string, CodeBlock>,
  compilerOptions: Record<string, unknown>,
  fromLibrary: (specifier: string) => boolean,
): Promise<Array<SkillBlockFinding>> {
  return withNativeCompiler(native, root, virtualDir, async (open) => {
    const findings: Array<SkillBlockFinding> = []
    const { program, checker } = await open(
      new Map([...virtual].map(([path, block]) => [path, block.code])),
      compilerOptions,
    )
    for (const [path, block] of virtual) {
      const source = await program.getSourceFile(path)
      if (!source) continue
      const found: Array<SkillBlockFinding> = []
      // The same line breaks as getLineAndCharacterOfPosition in TypeScript 6.
      const lineStarts = native.scanner.computeLineStarts(block.code)
      const at = (position: number) => {
        let line = 0
        while (
          lineStarts[line + 1] !== undefined &&
          lineStarts[line + 1]! <= position
        )
          line++
        return block.line + line
      }
      for (const diagnostic of [
        ...(await program.getSyntacticDiagnostics(path)),
        ...(await program.getSemanticDiagnostics(path)),
      ]) {
        const finding = diagnosticFinding(
          block,
          // A native diagnostic's pos is where the error starts, like start
          // in TypeScript 6; it does not include leading trivia.
          at(diagnostic.pos),
          diagnostic.code,
          nativeMessage(diagnostic),
          fromLibrary,
        )
        if (finding) found.push(finding)
      }
      for (const statement of source.statements) {
        if (
          !native.is.isImportDeclaration(statement) ||
          !native.is.isStringLiteral(statement.moduleSpecifier) ||
          !fromLibrary(statement.moduleSpecifier.text)
        )
          continue
        const bindings = statement.importClause?.namedBindings
        if (!bindings || !native.is.isNamedImports(bindings)) continue
        for (const element of bindings.elements) {
          let symbol = await checker.getSymbolAtLocation(element.name)
          if (symbol && symbol.flags & native.api.SymbolFlags.Alias)
            symbol = await checker.getAliasedSymbol(symbol)
          const tag = symbol
            ? (await symbol.getJsDocTags(checker)).find(
                (entry) => entry.name === 'deprecated',
              )
            : undefined
          if (tag)
            found.push(
              deprecationFinding(
                block,
                // Skips leading trivia, like getStart in TypeScript 6.
                at(native.ast.getTokenPosOfNode(element, source)),
                element.name.text,
                tag.text ?? '',
              ),
            )
        }
      }
      findings.push(...expectedFindings(block, found))
    }
    return findings
  })
}

// Partial examples leave out names, globals, and external modules on purpose;
// only a missing module from the documented library is reported.
function diagnosticFinding(
  block: CodeBlock,
  line: number,
  code: number,
  message: string,
  fromLibrary: (specifier: string) => boolean,
): SkillBlockFinding | null {
  if (partialSnippetCodes.has(code)) return null
  if (missingModuleCodes.has(code)) {
    const specifier = /Cannot find module '([^']+)'/.exec(message)?.[1]
    if (!specifier || !fromLibrary(specifier)) return null
  }
  return {
    file: block.file,
    line,
    message: `TS${code}: ${message}`,
    severity: 'error',
  }
}

function expectedFindings(
  block: CodeBlock,
  found: Array<SkillBlockFinding>,
): Array<SkillBlockFinding> {
  if (!block.expectError) return found
  const reported = [
    ...new Set(
      found
        .filter((finding) => finding.severity === 'error')
        .map((finding) => finding.message.split(':')[0]!),
    ),
  ]
  const expected = block.expectError
  if (reported.length && expected.every((code) => reported.includes(code)))
    return []
  const outcome = reported.length
    ? `the example reported ${reported.join(', ')}.`
    : 'the example compiles.'
  return [
    {
      file: block.file,
      line: block.line - 1,
      message: expected.length
        ? `Expected ${expected.join(', ')}, but ${outcome}`
        : `Expected an error, but ${outcome} Remove expect-error or correct the example.`,
      severity: 'error',
    },
  ]
}

function deprecationFinding(
  block: CodeBlock,
  line: number,
  name: string,
  detail: string,
): SkillBlockFinding {
  detail = detail.trim()
  return {
    file: block.file,
    line,
    message: `${name} is deprecated${detail ? `: ${detail}` : ''}`,
    severity: 'warning',
  }
}

// One-line summary per skill for review items, in one program per package.
// Skills without code blocks, or whose blocks could not be checked, are left
// out of the result.
export async function describeSkillExamples(
  root: string,
  files: Array<string>,
): Promise<Map<string, string>> {
  const fsCache = createIntentFsCache()
  const groups = new Map<
    string,
    { packageDir: string; library: string; files: Array<string> }
  >()
  for (const file of files) {
    const absolute = resolve(root, file)
    const { packageRoot } = resolveProjectContext({
      cwd: root,
      targetPath: absolute,
      fsCache,
    })
    if (!packageRoot) continue
    let library = readScalarField(parseFrontmatter(absolute), 'library')
    if (!library) {
      const name = fsCache.readPackageJson(packageRoot)?.name
      if (typeof name !== 'string') continue
      library = name
    }
    const key = `${packageRoot}\0${library}`
    const group = groups.get(key) ?? {
      packageDir: packageRoot,
      library,
      files: [],
    }
    group.files.push(file)
    groups.set(key, group)
  }
  const summaries = new Map<string, string>()
  const cache: SkillBlockCache = {}
  for (const group of groups.values()) {
    const skills = group.files.map((file) => ({
      file,
      content: readFileSync(resolve(root, file), 'utf8'),
    }))
    const result = await checkSkillBlocks({
      root,
      packageDir: group.packageDir,
      library: group.library,
      skills,
      cache,
      fsCache,
    })
    for (const [file, summary] of summarizeSkillExamples(result, skills))
      summaries.set(file, summary)
  }
  return summaries
}

// Share the result of validation with the maintainer report, without retaining
// compiler state across invocations or skipping any validation roots.
export function summarizeSkillExamples(
  result: SkillBlockCheck,
  skills: ReadonlyArray<{ file: string; content: string }>,
): Map<string, string> {
  const summaries = new Map<string, string>()
  if (result.skipped) return summaries
  for (const skill of skills) {
    if (!extractCodeBlocks(skill.file, codeFences(skill.content)).length)
      continue
    const errors = result.findings.filter(
      (finding) => finding.file === skill.file && finding.severity === 'error',
    )
    summaries.set(
      skill.file,
      errors.length
        ? `${errors.length} example error(s), first at line ${errors[0]!.line}`
        : 'examples still compile',
    )
  }
  return summaries
}
