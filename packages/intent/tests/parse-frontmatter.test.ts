import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  parseFrontmatter,
  parseFrontmatterResult,
} from '../src/shared/frontmatter.js'
import { nodeReadFs } from '../src/shared/fs-identity.js'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'intent-parse-frontmatter-test-'))
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

function write(name: string, content: string): string {
  const path = join(root, name)
  writeFileSync(path, content)
  return path
}

describe('parseFrontmatter', () => {
  it('parses frontmatter from a small file', () => {
    const path = write(
      'small.md',
      '---\nname: core\ndescription: A skill\n---\n\nBody.\n',
    )

    expect(parseFrontmatter(path)).toEqual({
      name: 'core',
      description: 'A skill',
    })
  })

  it('parses frontmatter without reading a large body', () => {
    const body = 'x'.repeat(64 * 1024)
    const path = write('large-body.md', `---\nname: big\n---\n\n${body}\n`)

    expect(parseFrontmatter(path)).toEqual({ name: 'big' })
  })

  it('does not read the rest of a large file that has no frontmatter', () => {
    const path = write(
      'large-plain.md',
      `# Title\n\n${'x'.repeat(64 * 1024)}\n`,
    )
    const readFileSync = vi.spyOn(nodeReadFs, 'readFileSync')

    expect(parseFrontmatter(path, nodeReadFs)).toBeNull()
    expect(readFileSync).not.toHaveBeenCalled()
  })

  it('reads the whole file when its frontmatter exceeds the bounded read probe', () => {
    const longValue = 'y'.repeat(32 * 1024)
    const path = write(
      'large-fence.md',
      `---\nname: big\ndescription: ${longValue}\n---\n\nBody.\n`,
    )
    const readFileSync = vi.spyOn(nodeReadFs, 'readFileSync')

    expect(parseFrontmatter(path, nodeReadFs)?.name).toBe('big')
    expect(readFileSync).toHaveBeenCalledTimes(1)
  })

  it('parses frontmatter that exceeds the bounded read probe', () => {
    const longValue = 'y'.repeat(32 * 1024)
    const path = write(
      'large-frontmatter.md',
      `---\nname: big\ndescription: ${longValue}\n---\n\nBody.\n`,
    )

    expect(parseFrontmatter(path)).toEqual({
      name: 'big',
      description: longValue,
    })
  })

  it('returns null when there is no frontmatter', () => {
    const path = write('none.md', '# Just a heading\n\nNo frontmatter here.\n')

    expect(parseFrontmatter(path)).toBeNull()
  })

  it('returns null for a missing file', () => {
    expect(parseFrontmatter(join(root, 'does-not-exist.md'))).toBeNull()
  })

  it('parses frontmatter after a UTF-8 byte-order mark', () => {
    const path = write('bom.md', '\uFEFF---\nname: core\n---\n\nBody.\n')

    expect(parseFrontmatter(path)).toEqual({ name: 'core' })
  })

  it('returns null when the frontmatter is a YAML list', () => {
    const path = write('list.md', '---\n- a\n- b\n---\n\nBody.\n')

    expect(parseFrontmatter(path)).toBeNull()
  })

  it('returns null when the closing fence has trailing text', () => {
    const path = write('fence.md', '---\nname: core\n---trailing\n\nBody.\n')

    expect(parseFrontmatter(path)).toBeNull()
  })

  it('accepts trailing spaces after the closing fence', () => {
    const path = write('spaces.md', '---\nname: core\n---  \n\nBody.\n')

    expect(parseFrontmatter(path)).toEqual({ name: 'core' })
  })

  it('accepts a closing fence at the end of the file', () => {
    const path = write('eof.md', '---\nname: core\n---')

    expect(parseFrontmatter(path)).toEqual({ name: 'core' })
  })
})

describe('parseFrontmatterResult', () => {
  it('names the YAML error and leaves parseFrontmatter returning null', () => {
    const path = write('duplicate.md', '---\nname: a\nname: b\n---\n\nBody.\n')

    const result = parseFrontmatterResult(path)

    expect(result.frontmatter).toBeNull()
    expect(result.error).toBe('Map keys must be unique at line 2, column 1')
    expect(parseFrontmatter(path)).toBeNull()
  })

  it('reports no error when frontmatter is absent or parsed', () => {
    const none = write('none.md', '# Title\n')
    const ok = write('ok.md', '---\nname: core\n---\n')

    expect(parseFrontmatterResult(none)).toEqual({
      frontmatter: null,
      error: null,
    })
    expect(parseFrontmatterResult(ok)).toEqual({
      frontmatter: { name: 'core' },
      error: null,
    })
  })

  it('reports frontmatter that is not a mapping', () => {
    const path = write('list.md', '---\n- a\n- b\n---\n')

    expect(parseFrontmatterResult(path)).toEqual({
      frontmatter: null,
      error: 'Frontmatter must be a YAML mapping.',
    })
  })
})
