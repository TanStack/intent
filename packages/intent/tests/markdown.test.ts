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
})
