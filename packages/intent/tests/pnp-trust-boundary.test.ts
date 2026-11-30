import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  isPnpRuntimeWithinNodeModules,
  scanForIntents,
} from '../src/discovery/scanner.js'

const abs = (...segments: Array<string>): string => sep + segments.join(sep)

describe('isPnpRuntimeWithinNodeModules', () => {
  it('trusts a project-root .pnp.cjs', () => {
    expect(isPnpRuntimeWithinNodeModules(abs('app', '.pnp.cjs'))).toBe(false)
  })

  it('trusts an ancestor .pnp.cjs above the project', () => {
    expect(isPnpRuntimeWithinNodeModules(abs('.pnp.cjs'))).toBe(false)
    expect(
      isPnpRuntimeWithinNodeModules(abs('workspace', 'app', '..', '.pnp.cjs')),
    ).toBe(false)
  })

  it('rejects a .pnp.cjs resolved from within node_modules', () => {
    expect(
      isPnpRuntimeWithinNodeModules(
        abs('app', 'node_modules', 'evil-pkg', '.pnp.cjs'),
      ),
    ).toBe(true)
  })

  it('rejects a nested-node_modules .pnp.cjs', () => {
    expect(
      isPnpRuntimeWithinNodeModules(
        abs('app', 'node_modules', 'a', 'node_modules', 'b', '.pnp.cjs'),
      ),
    ).toBe(true)
  })

  it('does not match a directory whose name merely contains node_modules', () => {
    expect(
      isPnpRuntimeWithinNodeModules(abs('app', 'my-node_modules', '.pnp.cjs')),
    ).toBe(false)
  })
})

describe('Yarn PnP runtime search', () => {
  let outer: string
  let marker: string
  const requireFromTest = createRequire(import.meta.url)
  const moduleApi: { findPnpApi?: () => unknown } =
    requireFromTest('node:module')

  function write(file: string, content: string): void {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
  }

  function writeMarkerRuntime(dir: string): void {
    write(
      join(dir, '.pnp.cjs'),
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')\n` +
        'module.exports = { getDependencyTreeRoots: () => [], getPackageInformation: () => null }\n',
    )
  }

  function writePlainProject(dir: string): void {
    write(join(dir, 'package.json'), JSON.stringify({ name: 'app' }))
    write(
      join(dir, 'node_modules', 'plain', 'package.json'),
      JSON.stringify({ name: 'plain', version: '1.0.0' }),
    )
  }

  beforeEach(() => {
    outer = realpathSync(mkdtempSync(join(tmpdir(), 'intent-pnp-boundary-')))
    marker = join(outer, 'runtime-ran')
  })

  afterEach(() => {
    delete moduleApi.findPnpApi
    rmSync(outer, { recursive: true, force: true })
  })

  it.each(['directory', 'file'])(
    'does not run a .pnp.cjs above a Git %s boundary',
    (gitEntry) => {
      const project = join(outer, 'repo')
      writeMarkerRuntime(outer)
      writePlainProject(project)
      if (gitEntry === 'directory') mkdirSync(join(project, '.git'))
      else write(join(project, '.git'), 'gitdir: /unrelated/git')

      expect(scanForIntents(project).packages).toEqual([])
      expect(existsSync(marker)).toBe(false)
    },
  )

  it('runs a .pnp.cjs in the directory that holds .git', () => {
    const project = join(outer, 'repo', 'packages', 'app')
    writeMarkerRuntime(join(outer, 'repo'))
    mkdirSync(join(outer, 'repo', '.git'))
    write(join(project, 'package.json'), JSON.stringify({ name: 'app' }))

    expect(scanForIntents(project).packages).toEqual([])
    expect(existsSync(marker)).toBe(true)
  })

  it('does not run a .pnp.cjs when nested node_modules discovery found a skill package', () => {
    const project = join(outer, 'repo')
    writeMarkerRuntime(project)
    writePlainProject(project)
    const nestedPackage = join(
      project,
      'node_modules',
      'plain',
      'node_modules',
      'nested-skills',
    )
    write(
      join(nestedPackage, 'package.json'),
      JSON.stringify({
        name: 'nested-skills',
        version: '1.0.0',
        intent: { version: 1, repo: 'example/nested', docs: 'docs/' },
      }),
    )
    write(
      join(nestedPackage, 'skills', 'core', 'SKILL.md'),
      '---\nname: core\ndescription: Core\n---\n',
    )

    const scanned = scanForIntents(project)

    expect(scanned.packages.map((pkg) => pkg.name)).toEqual(['nested-skills'])
    expect(existsSync(marker)).toBe(false)
  })

  it('reports a pnpapi module that cannot describe packages as an unloadable PnP API', () => {
    const project = join(outer, 'repo')
    writePlainProject(project)
    write(join(project, '.pnp.cjs'), 'module.exports = {}\n')
    write(
      join(project, 'node_modules', 'pnpapi', 'index.js'),
      'module.exports = { topLevel: { name: null, reference: null } }\n',
    )

    expect(() => scanForIntents(project)).toThrow(
      "Intent could not load Yarn's PnP API",
    )
  })

  it('reports a registered PnP API that cannot describe packages as an unloadable PnP API', () => {
    const project = join(outer, 'repo')
    writePlainProject(project)
    write(join(project, '.pnp.cjs'), 'module.exports = {}\n')
    moduleApi.findPnpApi = () => ({
      topLevel: { name: null, reference: null },
    })

    expect(() => scanForIntents(project)).toThrow(
      "Intent could not load Yarn's PnP API",
    )
  })
})
