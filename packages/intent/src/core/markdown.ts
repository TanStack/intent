import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { isWithinOrEqual, toPosixPath } from '../shared/paths.js'

/**
 * A character that does not occur in `text`, taken from the Unicode private
 * use area so no path function treats it as a separator. Scanning for a free
 * code point keeps a destination that already contains such a character (a
 * literal U+E000, say) from being rewritten as a backslash.
 */
function pickPlaceholder(text: string): string {
  let codePoint = 0xe000
  while (text.includes(String.fromCharCode(codePoint))) codePoint++
  return String.fromCharCode(codePoint)
}

function splitDestinationSuffix(destination: string): {
  pathPart: string
  suffix: string
} {
  const hashIndex = destination.indexOf('#')
  const queryIndex = destination.indexOf('?')
  const suffixIndex =
    hashIndex === -1
      ? queryIndex
      : queryIndex === -1
        ? hashIndex
        : Math.min(hashIndex, queryIndex)

  if (suffixIndex === -1) {
    return { pathPart: destination, suffix: '' }
  }

  return {
    pathPart: destination.slice(0, suffixIndex),
    suffix: destination.slice(suffixIndex),
  }
}

function isExternalOrAbsoluteDestination(destination: string): boolean {
  return (
    destination === '' ||
    destination.startsWith('#') ||
    destination.startsWith('?') ||
    destination.startsWith('//') ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(destination) ||
    isAbsolute(destination)
  )
}

interface MarkdownDestinationRewriteContext {
  cwd: string
  resolvedPackageRoot: string
  skillDir: string
  rewrittenDestinations: Map<string, string>
}

// Matches at any backtick: the whole code span when a run of the same length
// closes it, otherwise only the opening run, which is then literal text.
const codeSpanOrBackticks = /(`+)(?!`)(?:[\s\S]*?(?<!`)\1(?!`))?/y

function skipBackticks(text: string, start: number): number {
  codeSpanOrBackticks.lastIndex = start
  codeSpanOrBackticks.test(text)
  return codeSpanOrBackticks.lastIndex
}

function findClosingBracket(text: string, start: number): number {
  let depth = 0

  for (let index = start; index < text.length; index++) {
    const char = text[index]!
    if (char === '\\') {
      index++
      continue
    }
    if (char === '`') {
      index = skipBackticks(text, index) - 1
      continue
    }
    if (char === '[') {
      depth++
      continue
    }
    if (char === ']') {
      depth--
      if (depth === 0) return index
    }
  }

  return -1
}

// The characters that can end or nest a bare destination. Jumping between
// them keeps the scan to one regex match per stop, not one per character.
const bareDestinationStop = /[\\()\s]/g

// A bare destination runs to whitespace, to the `)` that closes its link, or
// to the end of the text, and its own parentheses pair up. Returns -1 when
// they do not.
function findBareDestinationEnd(text: string, start: number): number {
  let depth = 0
  bareDestinationStop.lastIndex = start

  for (;;) {
    const stop = bareDestinationStop.exec(text)
    if (!stop) break

    const index = stop.index
    const char = stop[0]
    if (char === '\\') {
      bareDestinationStop.lastIndex = index + 2
      continue
    }
    if (char === '(') {
      depth++
      continue
    }
    if (char === ')') {
      if (depth === 0) return index
      depth--
      continue
    }
    return depth === 0 ? index : -1
  }

  return depth === 0 ? text.length : -1
}

// What may follow an inline destination: an optional title, then the `)`.
// Anything else means the brackets and parentheses are prose, not a link.
const inlineLinkTail =
  /(?:\s+(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\((?:\\[\s\S]|[^()\\])*\)))?\s*\)/y

// `[label]:` at the start of a line, up to its destination, which may stand
// on the next line. A footnote (`[^1]: text`) has the same shape and is not a
// definition.
const referenceDefinitionOpening =
  /^ {0,3}\[(?!\^)(?:\\.|[^\\[\]])+\]:[ \t]*(?:\r?\n[ \t]*)?/my

// What may follow a definition's destination: an optional title, which may
// start on the next line, then the end of the line. A next line that is not a
// title is the next definition, so the optional group gives it back.
const referenceDefinitionTail =
  /(?:(?:[ \t]+|[ \t]*\r?\n[ \t]*)(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\((?:\\[\s\S]|[^()\\])*\)))?[ \t]*(?:\r?\n|$)/y

interface LinkDestination {
  destination: string
  destinationStart: number
  destinationEnd: number
  angled: boolean
  linkEnd: number
}

// `tail` is the sticky pattern for what must follow the destination.
function readLinkDestination(
  text: string,
  start: number,
  tail: RegExp,
): LinkDestination | null {
  let cursor = start
  while (cursor < text.length && /\s/.test(text[cursor]!)) cursor++

  const angled = text[cursor] === '<'
  const destinationStart = angled ? cursor + 1 : cursor
  const destinationEnd = angled
    ? text.indexOf('>', destinationStart)
    : findBareDestinationEnd(text, destinationStart)
  if (destinationEnd === -1) return null

  const destination = text.slice(destinationStart, destinationEnd)
  if (angled && destination.includes('\n')) return null

  tail.lastIndex = angled ? destinationEnd + 1 : destinationEnd
  if (!tail.test(text)) return null

  return {
    destination,
    destinationStart,
    destinationEnd,
    angled,
    linkEnd: tail.lastIndex,
  }
}

// A code span or a link never runs past the block it is in. A blank line or
// an ATX heading is a block of its own; a block quote or a list item starts a
// new one.
const oneLineBlock = /^\s*$|^ {0,3}#{1,6}(?:[ \t]|$)/
const blockquoteStart = /^ {0,3}>/
// Leading spaces, a bullet or an ordered marker, and the spaces before the
// item's text. `* * *` and `- - -` are thematic breaks, not items. The
// validate scanner reads items by the same rule.
const listItemMarker = /^( *)(?!(?:[-*] *){3,}$)([-+*]|\d{1,9}[.)])( +|$)/

// Only a bullet or `1.` followed by text may interrupt a paragraph.
const paragraphInterruptingItem = /^ *(?:[-+*]|0*1[.)])[ \t]+\S/

interface FenceLine {
  marker: string
  info: string
  quoteDepth: number
  // The spaces between the quote marks, if any, and the marker.
  indent: number
}

const fenceOpening = /^((?: *> ?)*)( *)(`{3,}|~{3,})/

function readFenceLine(line: string): FenceLine | null {
  const match = fenceOpening.exec(line)
  const marker = match?.[3]
  if (!match || !marker) return null

  // Not trim(): a no-break space after the marker is text, not padding.
  const info = line.slice(match[0].length).replace(/^[ \t]+|[ \t]+$/g, '')
  if (marker.startsWith('`') && info.includes('`')) return null

  const quoteDepth = match[1]!.split('>').length - 1
  return { marker, info, quoteDepth, indent: match[2]!.length }
}

interface OpenFence {
  marker: string
  quoteDepth: number
  // The text column of the list item the fence is in, or 0.
  itemColumn: number
}

const quoteMark = /^ *> ?/

// The text of `line` that is inside the blockquote and list item of an open
// fence. Null when the line is outside them, which ends the fence.
function readFenceContainer(line: string, fence: OpenFence): string | null {
  if (fence.quoteDepth === 0 && fence.itemColumn === 0) return line

  let text = line
  for (let depth = 0; depth < fence.quoteDepth; depth++) {
    const mark = quoteMark.exec(text)
    if (!mark) return null
    text = text.slice(mark[0].length)
  }
  const outsideItem =
    fence.itemColumn > 0 &&
    /\S/.test(line) &&
    line.search(/[^ ]/) < fence.itemColumn
  return outsideItem ? null : text
}

// True when an odd run of backslashes precedes `index`, which makes the
// character there literal text.
function isEscaped(text: string, index: number): boolean {
  let backslashes = 0
  while (text[index - 1 - backslashes] === '\\') backslashes++
  return backslashes % 2 === 1
}

function indexOfUnescaped(text: string, char: string, from: number): number {
  let index = text.indexOf(char, from)
  while (index !== -1 && isEscaped(text, index)) {
    index = text.indexOf(char, index + 1)
  }
  return index
}

function rewriteMarkdownDestination({
  context,
  destination,
}: {
  context: MarkdownDestinationRewriteContext
  destination: string
}): string {
  if (isExternalOrAbsoluteDestination(destination)) return destination
  const cached = context.rewrittenDestinations.get(destination)
  if (cached !== undefined) return cached

  const { pathPart, suffix } = splitDestinationSuffix(destination)
  if (isExternalOrAbsoluteDestination(pathPart)) return destination

  // A backslash in a Markdown destination is an escape (`\)`), never a path
  // separator. Hide it from the path functions, which on Windows would
  // otherwise normalize it into `/`, and restore it in the rewritten output.
  const placeholder = pickPlaceholder(pathPart)
  const resolvedDestinationPath = resolve(
    context.skillDir,
    pathPart.replaceAll('\\', placeholder),
  )
  if (!isWithinOrEqual(resolvedDestinationPath, context.resolvedPackageRoot)) {
    return destination
  }

  const relativeToCwd = relative(context.cwd, resolvedDestinationPath)
  // Not isWithinOrEqual: cwd itself has an empty relative path, which cannot
  // be written as a destination, so it takes the absolute form too.
  const rewrittenPath =
    relativeToCwd &&
    relativeToCwd !== '..' &&
    !relativeToCwd.startsWith(`..${sep}`) &&
    !isAbsolute(relativeToCwd)
      ? relativeToCwd
      : resolvedDestinationPath

  const rewritten = `${toPosixPath(rewrittenPath).replaceAll(placeholder, '\\')}${suffix}`
  context.rewrittenDestinations.set(destination, rewritten)
  return rewritten
}

interface LinkDestinationRewriteRequest {
  context: MarkdownDestinationRewriteContext
  text: string
  link: LinkDestination
}

// The text from `link.destinationStart` to `link.linkEnd`, with the
// destination rewritten.
function rewriteLinkDestination({
  context,
  text,
  link,
}: LinkDestinationRewriteRequest): string {
  const rewritten = rewriteMarkdownDestination({
    context,
    destination: link.destination,
  })
  const closing = text.slice(link.destinationEnd, link.linkEnd)
  if (rewritten === link.destination) return rewritten + closing

  // Inside `<...>` a bracket of a directory name must be escaped.
  const angledPath = rewritten.replaceAll(/[<>]/g, '\\$&')
  if (link.angled) return angledPath + closing

  // A rewritten path can hold a space or an unpaired parenthesis (from a
  // directory name), and then it is only a destination inside `<...>`.
  const bareEnd = findBareDestinationEnd(rewritten, 0)
  return bareEnd === rewritten.length
    ? rewritten + closing
    : `<${angledPath}>${closing}`
}

interface InlineRewriteRequest {
  context: MarkdownDestinationRewriteContext
  text: string
}

function rewriteInlineDestinations({
  context,
  text,
}: InlineRewriteRequest): string {
  let output = ''
  let cursor = 0

  while (cursor < text.length) {
    const nextCodeStart = indexOfUnescaped(text, '`', cursor)
    const nextLinkStart = indexOfUnescaped(text, '[', cursor)

    if (nextLinkStart === -1) {
      output += text.slice(cursor)
      break
    }

    if (nextCodeStart !== -1 && nextCodeStart < nextLinkStart) {
      const codeEnd = skipBackticks(text, nextCodeStart)
      output += text.slice(cursor, codeEnd)
      cursor = codeEnd
      continue
    }

    const labelStart = nextLinkStart + 1
    const labelEnd = findClosingBracket(text, nextLinkStart)
    const link =
      labelEnd !== -1 && text[labelEnd + 1] === '('
        ? readLinkDestination(text, labelEnd + 2, inlineLinkTail)
        : null
    if (!link) {
      // This bracket is prose; a link can still start right after it.
      output += text.slice(cursor, labelStart)
      cursor = labelStart
      continue
    }

    // A label can hold an image with a destination of its own.
    const label = text.slice(labelStart, labelEnd)
    const rewrittenLabel = rewriteInlineDestinations({ context, text: label })
    const rewrittenDestination = rewriteLinkDestination({ context, text, link })
    output +=
      text.slice(cursor, labelStart) +
      rewrittenLabel +
      text.slice(labelEnd, link.destinationStart) +
      rewrittenDestination
    cursor = link.linkEnd
  }

  return output
}

interface ParagraphRewriteRequest {
  context: MarkdownDestinationRewriteContext
  paragraph: string
}

function rewriteParagraphDestinations({
  context,
  paragraph,
}: ParagraphRewriteRequest): string {
  if (!paragraph.includes('[')) return paragraph

  // Reference definitions stand only at the start of a paragraph; the same
  // text after prose is prose.
  let output = ''
  let cursor = 0
  for (;;) {
    referenceDefinitionOpening.lastIndex = cursor
    if (!referenceDefinitionOpening.test(paragraph)) break

    const link = readLinkDestination(
      paragraph,
      referenceDefinitionOpening.lastIndex,
      referenceDefinitionTail,
    )
    if (!link) break

    const rewrittenDestination = rewriteLinkDestination({
      context,
      text: paragraph,
      link,
    })
    output +=
      paragraph.slice(cursor, link.destinationStart) + rewrittenDestination
    cursor = link.linkEnd
  }

  const prose = paragraph.slice(cursor)
  return output + rewriteInlineDestinations({ context, text: prose })
}

export function rewriteLoadedSkillMarkdownDestinations({
  content,
  cwd,
  packageRoot,
  skillFilePath,
}: {
  content: string
  cwd: string
  packageRoot: string
  skillFilePath: string
}): string {
  const context: MarkdownDestinationRewriteContext = {
    cwd,
    resolvedPackageRoot: resolve(cwd, packageRoot),
    skillDir: dirname(skillFilePath),
    rewrittenDestinations: new Map(),
  }
  let openFence: OpenFence | null = null
  // Text columns of the list items that are still open, outermost first.
  const itemColumns: Array<number> = []
  // Prose lines of the block being read. A code span or a link can run over
  // several of them, so they are rewritten together.
  let paragraph = ''
  // Whether the paragraph began on a list item line: the next item at the
  // same level then ends it, whatever its number.
  let paragraphIsItem = false
  let output = ''
  const takeRewrittenParagraph = (): string => {
    const rewritten = rewriteParagraphDestinations({ context, paragraph })
    paragraph = ''
    paragraphIsItem = false
    return rewritten
  }
  const parts = content.split(/(\r?\n)/)

  for (let index = 0; index < parts.length; index += 2) {
    const line = parts[index] ?? ''
    const newline = parts[index + 1] ?? ''

    if (openFence !== null) {
      const text = readFenceContainer(line, openFence)
      if (text !== null) {
        output += line + newline
        const closing = readFenceLine(text)
        // A fence is a run of one character, so this holds only for a run of
        // the opening character that is at least as long as the opening run.
        const closesFence =
          closing !== null &&
          closing.info === '' &&
          closing.marker.startsWith(openFence.marker)
        if (closesFence) openFence = null
        continue
      }
      // The line left the blockquote or list item that held the fence: the
      // fence ends unclosed and the line is read as prose.
      openFence = null
    }

    const lineIndent = line.search(/[^ ]/)
    if (lineIndent !== -1) {
      while ((itemColumns.at(-1) ?? 0) > lineIndent) itemColumns.pop()
    }
    // Indented by more than 3 spaces from its container, a line is code or
    // paragraph text: it starts no list item, block quote, or fence.
    const isContainerText = lineIndent - (itemColumns.at(-1) ?? 0) > 3
    const item = isContainerText ? null : listItemMarker.exec(line)
    let textColumn = 0
    if (item) {
      const padding = item[3]!.length
      const hasText = item[0].length < line.length
      const textOffset = hasText && padding <= 4 ? padding : 1
      textColumn = item[1]!.length + item[2]!.length + textOffset
      itemColumns.push(textColumn)
    }

    // A fence may open on the line of its list marker.
    const fence = isContainerText
      ? null
      : readFenceLine(textColumn ? line.slice(textColumn) : line)
    const itemColumn = itemColumns.at(-1) ?? 0
    const isFenceOpening =
      fence !== null &&
      (fence.quoteDepth > 0
        ? fence.indent <= 3
        : textColumn + fence.indent - itemColumn <= 3)
    if (fence && isFenceOpening) {
      output += takeRewrittenParagraph() + line + newline
      openFence = {
        marker: fence.marker,
        quoteDepth: fence.quoteDepth,
        itemColumn,
      }
      continue
    }

    const isOneLineBlock = oneLineBlock.test(line)
    const endsParagraph =
      isOneLineBlock ||
      (!isContainerText && blockquoteStart.test(line)) ||
      (item !== null &&
        (paragraphIsItem || paragraphInterruptingItem.test(line)))
    if (endsParagraph) output += takeRewrittenParagraph()
    if (paragraph === '') paragraphIsItem = item !== null
    paragraph += line + newline
    if (isOneLineBlock) output += takeRewrittenParagraph()
  }

  output += takeRewrittenParagraph()
  return output
}
