import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { rewriteLoadedSkillMarkdownDestinations } from '../src/core/markdown.js'

const cwd = '/repo'
const packageRoot = join(cwd, 'node_modules', 'pkg')
const skillFilePath = join(packageRoot, 'skills', 'core', 'SKILL.md')

function rewrite(content: string): string {
  return rewriteLoadedSkillMarkdownDestinations({
    content,
    cwd,
    packageRoot,
    skillFilePath,
  })
}

describe('rewriteLoadedSkillMarkdownDestinations', () => {
  it('rewrites nested-label links while preserving query and hash suffixes', () => {
    expect(rewrite('[API [v1]](docs/api.md?raw=1#setup)')).toBe(
      '[API [v1]](node_modules/pkg/skills/core/docs/api.md?raw=1#setup)',
    )
  })

  it('rewrites image destinations with escaped closing parens', () => {
    expect(rewrite('![Diagram](assets/flow\\).png)')).toBe(
      '![Diagram](node_modules/pkg/skills/core/assets/flow\\).png)',
    )
  })

  it('keeps private-use characters in destinations intact alongside escapes', () => {
    expect(rewrite('[Odd](docs/a\uE000b\\).md)')).toBe(
      '[Odd](node_modules/pkg/skills/core/docs/a\uE000b\\).md)',
    )
  })

  it('preserves malformed inline links', () => {
    expect(rewrite('[Broken](docs/api.md')).toBe('[Broken](docs/api.md')
  })

  it('does not rewrite links in fenced code blocks', () => {
    expect(rewrite('~~~md\n[Keep](docs/api.md)\n~~~')).toBe(
      '~~~md\n[Keep](docs/api.md)\n~~~',
    )
  })

  it('keeps a four-backtick fence open across a three-backtick block inside it', () => {
    expect(
      rewrite(
        '````md\n```ts\n[Keep](docs/a.md)\n```\n````\n\n[Real](docs/b.md)',
      ),
    ).toBe(
      '````md\n```ts\n[Keep](docs/a.md)\n```\n````\n\n[Real](node_modules/pkg/skills/core/docs/b.md)',
    )
  })

  it('rewrites a link that follows an unclosed bracket on its line', () => {
    expect(rewrite('For x in [0, 1) see [a](docs/a.md)')).toBe(
      'For x in [0, 1) see [a](node_modules/pkg/skills/core/docs/a.md)',
    )
  })

  it('rewrites a link that follows a lone backtick on its line', () => {
    expect(rewrite('A 5` gap, then [a](docs/a.md)')).toBe(
      'A 5` gap, then [a](node_modules/pkg/skills/core/docs/a.md)',
    )
  })

  it('rewrites a link whose label continues on the next line', () => {
    expect(rewrite('See [the long\nlabel](docs/a.md) first.')).toBe(
      'See [the long\nlabel](node_modules/pkg/skills/core/docs/a.md) first.',
    )
  })

  it('rewrites a link whose destination starts on the next line', () => {
    expect(rewrite('See [a](\ndocs/a.md) first.')).toBe(
      'See [a](\nnode_modules/pkg/skills/core/docs/a.md) first.',
    )
  })

  it('rewrites both destinations of an image inside a link', () => {
    expect(rewrite('[![alt](assets/d.png)](docs/a.md)')).toBe(
      '[![alt](node_modules/pkg/skills/core/assets/d.png)](node_modules/pkg/skills/core/docs/a.md)',
    )
  })

  it('rewrites a link whose label holds a code span with a bracket', () => {
    expect(rewrite('[the `a]` option](docs/a.md)')).toBe(
      '[the `a]` option](node_modules/pkg/skills/core/docs/a.md)',
    )
  })

  it('rewrites reference definitions', () => {
    expect(
      rewrite(
        'See [the guide][g].\n\n[g]: ./references/guide.md\n[api]: <docs/api.md> "API"',
      ),
    ).toBe(
      'See [the guide][g].\n\n[g]: node_modules/pkg/skills/core/references/guide.md\n[api]: <node_modules/pkg/skills/core/docs/api.md> "API"',
    )
  })

  it('does not rewrite a link inside a code span that runs over two lines', () => {
    expect(rewrite('Write `the link\n[a](docs/a.md)` as shown.')).toBe(
      'Write `the link\n[a](docs/a.md)` as shown.',
    )
  })

  it('does not let a lone backtick in one list item open a code span in the next', () => {
    expect(rewrite('- Leave a 5` gap.\n- Write `[a](docs/a.md)`.')).toBe(
      '- Leave a 5` gap.\n- Write `[a](docs/a.md)`.',
    )
  })

  it('wraps a rewritten destination that holds a space in angle brackets', () => {
    const spacedPackageRoot = join(cwd, 'my packages', 'pkg')
    expect(
      rewriteLoadedSkillMarkdownDestinations({
        content: '[a](docs/a.md)',
        cwd,
        packageRoot: spacedPackageRoot,
        skillFilePath: join(spacedPackageRoot, 'skills', 'core', 'SKILL.md'),
      }),
    ).toBe('[a](<my packages/pkg/skills/core/docs/a.md>)')
  })

  it('wraps a rewritten destination that holds an unbalanced parenthesis in angle brackets', () => {
    const parenPackageRoot = join(cwd, 'r)x', 'pkg')
    expect(
      rewriteLoadedSkillMarkdownDestinations({
        content: '[a](docs/a.md)',
        cwd,
        packageRoot: parenPackageRoot,
        skillFilePath: join(parenPackageRoot, 'skills', 'core', 'SKILL.md'),
      }),
    ).toBe('[a](<r)x/pkg/skills/core/docs/a.md>)')
  })

  it('rewrites a reference definition whose title holds escaped quotes', () => {
    expect(rewrite('[g]: docs/a.md "A \\"quoted\\" title"')).toBe(
      '[g]: node_modules/pkg/skills/core/docs/a.md "A \\"quoted\\" title"',
    )
  })

  it('rewrites the next definition after one whose title is on the next line', () => {
    expect(
      rewrite('[first]: docs/a.md\n  "First title"\n[second]: docs/b.md'),
    ).toBe(
      '[first]: node_modules/pkg/skills/core/docs/a.md\n  "First title"\n[second]: node_modules/pkg/skills/core/docs/b.md',
    )
  })

  it('escapes angle brackets in a rewritten destination that is wrapped in them', () => {
    const oddPackageRoot = join(cwd, 'a<b > c', 'pkg')
    const skillFile = join(oddPackageRoot, 'skills', 'core', 'SKILL.md')
    expect(
      rewriteLoadedSkillMarkdownDestinations({
        content: '[a](docs/a.md) [b](<docs/b.md>)',
        cwd,
        packageRoot: oddPackageRoot,
        skillFilePath: skillFile,
      }),
    ).toBe(
      '[a](<a\\<b \\> c/pkg/skills/core/docs/a.md>) [b](<a\\<b \\> c/pkg/skills/core/docs/b.md>)',
    )
  })

  it('leaves an escaped bracket and an escaped backtick as text', () => {
    expect(rewrite('\\[sample](docs/a.md)')).toBe('\\[sample](docs/a.md)')
    expect(rewrite('Escaped \\` [x](docs/a.md) \\`.')).toBe(
      'Escaped \\` [x](node_modules/pkg/skills/core/docs/a.md) \\`.',
    )
  })

  it('leaves a link inside a quoted fence alone and rewrites the link after it', () => {
    expect(
      rewrite(
        '> ~~~text\n> [sample](docs/a.md)\n> ~~~\n\n[real](docs/b.md)\n\n> ```\n> [in](docs/c.md)\n\n[out](docs/d.md)',
      ),
    ).toBe(
      '> ~~~text\n> [sample](docs/a.md)\n> ~~~\n\n[real](node_modules/pkg/skills/core/docs/b.md)\n\n> ```\n> [in](docs/c.md)\n\n[out](node_modules/pkg/skills/core/docs/d.md)',
    )
  })

  it('does not close a fence on a line that ends in a no-break space', () => {
    expect(
      rewrite('~~~text\n[keep](docs/a.md)\n~~~\u00a0\n[keep](docs/b.md)'),
    ).toBe('~~~text\n[keep](docs/a.md)\n~~~\u00a0\n[keep](docs/b.md)')
  })

  it('does not open a fence on an indented line or a backtick line with a backtick after it', () => {
    expect(rewrite('    ~~~text\n[a](docs/a.md)')).toBe(
      '    ~~~text\n[a](node_modules/pkg/skills/core/docs/a.md)',
    )
    expect(rewrite('```code``` here\n[a](docs/a.md)')).toBe(
      '```code``` here\n[a](node_modules/pkg/skills/core/docs/a.md)',
    )
  })

  it('opens a fence on the line of its list marker', () => {
    expect(
      rewrite('- ~~~text\n  [keep](docs/a.md)\n  ~~~\n\n[a](docs/b.md)'),
    ).toBe(
      '- ~~~text\n  [keep](docs/a.md)\n  ~~~\n\n[a](node_modules/pkg/skills/core/docs/b.md)',
    )
  })

  it('ends an unclosed fence when its list item ends', () => {
    expect(rewrite('1. Item\n\n    ~~~text\n\n[real](docs/a.md)')).toBe(
      '1. Item\n\n    ~~~text\n\n[real](node_modules/pkg/skills/core/docs/a.md)',
    )
  })

  it('does not let a numbered line other than 1 interrupt a paragraph', () => {
    expect(rewrite('Example: `\n2. [sample](docs/a.md)`')).toBe(
      'Example: `\n2. [sample](docs/a.md)`',
    )
    expect(rewrite('1. a `x\n2. [b](docs/a.md) y`')).toBe(
      '1. a `x\n2. [b](node_modules/pkg/skills/core/docs/a.md) y`',
    )
  })

  it('rewrites a link in a block quote after a stray backtick', () => {
    expect(rewrite('A stray `.\n> [missing](docs/a.md) and `code`.')).toBe(
      'A stray `.\n> [missing](node_modules/pkg/skills/core/docs/a.md) and `code`.',
    )
  })
})
