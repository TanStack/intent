import { basename, dirname } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isMap, isNode, isScalar, parseDocument } from 'yaml'
import { errorMessage, isRecord } from '../shared/guards.js'
import type { Pair } from 'yaml'
import type { FileChange } from '../maintainer/files.js'

export const agentSkillNamePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const metadataKeys = [
  'type',
  'library',
  'library_version',
  'framework',
] as const

function fieldPair(map: unknown, key: string): Pair | undefined {
  if (!isMap(map)) return undefined
  return map.items.find((pair) => isScalar(pair.key) && pair.key.value === key)
}

function joinComments(
  kept: string | null | undefined,
  removed: string | null | undefined,
): string | null | undefined {
  return kept && removed ? `${kept}\n${removed}` : (kept ?? removed)
}

// A comment line above a field belongs to its key node; a comment between the
// key and the value, or at the end of the line, belongs to its value node.
// All of them stay with the field that remains.
function keepComments(kept: Pair, removed: Pair): void {
  if (isNode(kept.key) && isNode(removed.key))
    kept.key.commentBefore = joinComments(
      kept.key.commentBefore,
      removed.key.commentBefore,
    )
  if (isNode(kept.value) && isNode(removed.value)) {
    kept.value.commentBefore = joinComments(
      kept.value.commentBefore,
      removed.value.commentBefore,
    )
    kept.value.comment = joinComments(kept.value.comment, removed.value.comment)
  }
}

export function planFrontmatterRepair(path: string, source: string) {
  const changes: Array<string> = []
  const problems: Array<string> = []
  const match = source.match(
    /^---(\r?\n)([\s\S]*?)(\r?\n)---(\r?\n?)([\s\S]*)$/,
  )
  if (!match) return { changes, problems: ['Missing or invalid frontmatter'] }
  const [, opening, frontmatter, closing, afterClose, body] = match
  const document = parseDocument(frontmatter!)
  if (document.errors.length)
    return {
      changes,
      problems: document.errors.map(
        (error) => `Invalid YAML frontmatter: ${error.message}`,
      ),
    }
  let fields: unknown
  try {
    fields = document.toJS()
  } catch (error) {
    return {
      changes,
      problems: [`Invalid YAML frontmatter: ${errorMessage(error)}`],
    }
  }
  if (!isRecord(fields))
    return { changes, problems: ['Frontmatter must be a mapping'] }
  const fm = fields
  const expected = { ...fm }
  const metadata = fm.metadata
  const canMove = metadata === undefined || isRecord(metadata)
  if (canMove) {
    for (const key of metadataKeys) {
      if (
        typeof fm[key] === 'string' &&
        document.hasIn(['metadata', key]) &&
        document.getIn(['metadata', key]) !== fm[key]
      )
        problems.push(
          `Conflicting values for "${key}" and "metadata.${key}"; choose the correct value before fixing.`,
        )
    }
    // Never choose between conflicting values, including while fixing another
    // field in the same file. The maintainer must resolve the conflict first.
    if (problems.length) return { fields: fm, changes, problems }
  } else problems.push('metadata must be a mapping')

  let next: string
  try {
    const parent = basename(dirname(path))
    if (
      typeof fm.name === 'string' &&
      fm.name !== parent &&
      parent.length <= 64 &&
      agentSkillNamePattern.test(parent)
    ) {
      document.set('name', parent)
      expected.name = parent
      changes.push(`rewrite name to "${parent}"`)
    }
    if (canMove) {
      const expectedMetadata = { ...metadata }
      for (const key of metadataKeys) {
        if (typeof fm[key] !== 'string') continue
        const field = fieldPair(document.contents, key)
        if (!field) throw new Error(`Cannot locate top-level "${key}"`)
        document.delete(key)
        const duplicate = fieldPair(document.get('metadata', true), key)
        if (duplicate) {
          keepComments(duplicate, field)
          changes.push(
            `remove duplicate top-level "${key}"; metadata.${key} has the same value`,
          )
        } else {
          // The whole entry moves, so its key and value nodes take the
          // comments that describe the field with them.
          if (!document.has('metadata')) {
            const emptyMetadata = document.createNode({})
            document.set('metadata', emptyMetadata)
          }
          document.addIn(['metadata'], field)
          changes.push(`move top-level "${key}" under metadata.${key}`)
        }
        expectedMetadata[key] = fm[key]
        expected.metadata = expectedMetadata
        delete expected[key]
      }
    }
    if (!changes.length) return { fields: fm, changes, problems }
    next = document.toString({ lineWidth: 0 }).replace(/\r?\n$/, '')
    const parsed = parseDocument(next)
    if (parsed.errors.length || !isDeepStrictEqual(parsed.toJS(), expected))
      throw new Error('Unexpected frontmatter change')
  } catch (error) {
    // The yaml package signals an edit it cannot make, such as one through an
    // alias, with a plain Error or a ReferenceError. Any other error is a
    // defect in this code and must not read as a repair problem.
    const cannotPreserve =
      error instanceof ReferenceError ||
      (error instanceof Error && error.constructor === Error)
    if (!cannotPreserve) throw error
    return {
      fields: fm,
      changes: [],
      problems: [
        ...problems,
        'Repair cannot preserve unrelated frontmatter values and aliases; review this migration manually.',
      ],
    }
  }
  if (opening === '\r\n') next = next.replace(/\r?\n/g, '\r\n')
  const change: FileChange = {
    path,
    source,
    content: `---${opening}${next}${closing}---${afterClose}${body}`,
  }
  return { fields: fm, changes, problems, change }
}
