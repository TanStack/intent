import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createIntentFsCache } from '../src/discovery/fs-cache.js'
import {
  formatRuntimeSkillLookupComment,
  isAbsolutePath,
  rewriteSkillLoadPaths,
} from '../src/skills/paths.js'
import type { SkillEntry } from '../src/shared/types.js'

const tempDirs: Array<string> = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function tempRoot(): string {
  const tempDir = mkdtempSync(join(tmpdir(), 'intent-skill-paths-'))
  // Real path: a link's identity is its real path, so the root must be one too.
  const root = realpathSync(tempDir)
  tempDirs.push(root)
  return root
}

function skill(path: string): SkillEntry {
  return {
    name: 'core',
    path,
    description: '',
  }
}

describe('skill path helpers', () => {
  it('detects absolute paths across common operating systems', () => {
    expect(isAbsolutePath('/home/sarah/project/SKILL.md')).toBe(true)
    expect(isAbsolutePath('C:\\Users\\sarah\\project\\SKILL.md')).toBe(true)
    expect(isAbsolutePath('C:/Users/sarah/project/SKILL.md')).toBe(true)
    expect(isAbsolutePath('\\\\server\\share\\project\\SKILL.md')).toBe(true)
    expect(
      isAbsolutePath('node_modules/@tanstack/query/skills/core/SKILL.md'),
    ).toBe(false)
  })

  it('rewrites to stable node_modules load paths when a top-level package path exists', () => {
    const root = tempRoot()
    const packageRoot = join(root, 'node_modules', '@tanstack', 'query')
    const skillPath = join(packageRoot, 'skills', 'core', 'SKILL.md')
    mkdirSync(join(packageRoot, 'skills', 'core'), { recursive: true })
    const skills = [skill(skillPath)]

    rewriteSkillLoadPaths({
      getFsIdentity: createIntentFsCache().getFsIdentity,
      packageName: '@tanstack/query',
      packageRoot,
      projectRoot: root,
      skills,
    })

    expect(skills[0]!.path).toBe(
      'node_modules/@tanstack/query/skills/core/SKILL.md',
    )
  })

  it('does not invent stable top-level load paths for pnpm-internal package paths', () => {
    const root = tempRoot()
    const packageRoot = join(
      root,
      'node_modules',
      '.pnpm',
      '@tanstack+query@5.0.0',
      'node_modules',
      '@tanstack',
      'query',
    )
    const skillPath = join(packageRoot, 'skills', 'core', 'SKILL.md')
    mkdirSync(join(packageRoot, 'skills', 'core'), { recursive: true })
    const skills = [skill(skillPath)]

    rewriteSkillLoadPaths({
      getFsIdentity: createIntentFsCache().getFsIdentity,
      packageName: '@tanstack/query',
      packageRoot,
      projectRoot: root,
      skills,
    })

    expect(skills[0]!.path).toContain('node_modules/.pnpm/')
    expect(skills[0]!.path).not.toBe(
      'node_modules/@tanstack/query/skills/core/SKILL.md',
    )
  })

  it('uses the stable node_modules load path when the top-level entry links to the same install', () => {
    const root = tempRoot()
    const packageRoot = join(root, 'packages', 'query')
    const skillPath = join(packageRoot, 'skills', 'core', 'SKILL.md')
    mkdirSync(join(packageRoot, 'skills', 'core'), { recursive: true })
    mkdirSync(join(root, 'node_modules', '@tanstack'), { recursive: true })
    symlinkSync(
      packageRoot,
      join(root, 'node_modules', '@tanstack', 'query'),
      'dir',
    )
    const skills = [skill(skillPath)]

    rewriteSkillLoadPaths({
      getFsIdentity: createIntentFsCache().getFsIdentity,
      packageName: '@tanstack/query',
      packageRoot,
      projectRoot: root,
      skills,
    })

    expect(skills[0]!.path).toBe(
      'node_modules/@tanstack/query/skills/core/SKILL.md',
    )
  })

  it('keeps the package path when the top-level entry is a different install', () => {
    const root = tempRoot()
    const packageRoot = join(
      root,
      'node_modules',
      'host',
      'node_modules',
      'pkg',
    )
    const skillPath = join(packageRoot, 'skills', 'core', 'SKILL.md')
    mkdirSync(join(packageRoot, 'skills', 'core'), { recursive: true })
    mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true })
    const skills = [skill(skillPath)]

    rewriteSkillLoadPaths({
      getFsIdentity: createIntentFsCache().getFsIdentity,
      packageName: 'pkg',
      packageRoot,
      projectRoot: root,
      skills,
    })

    expect(skills[0]!.path).toBe(
      'node_modules/host/node_modules/pkg/skills/core/SKILL.md',
    )
  })

  it('formats runtime lookup guidance without shell-specific tools', () => {
    const target = {
      packageName: '@tanstack/query',
      skillName: 'query-core/fetching',
    }

    const comment = formatRuntimeSkillLookupComment(target)

    expect(comment).toContain(
      'npm exec --no -- intent load @tanstack/query#query-core/fetching --path',
    )
    expect(comment).toContain('Do not copy the resolved path into this file.')
    expect(comment).not.toContain('grep')
    expect(comment).not.toContain('|')
  })
})
