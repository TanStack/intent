import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { parse as parseJsonc } from 'jsonc-parser/lib/esm/main.js'
import { YAMLParseError, parse as parseYaml } from 'yaml'
import { errorMessage, isRecord } from '../shared/guards.js'
import { hasAnySkillFile } from '../shared/skill-files.js'
import { compileWildcardPattern } from './excludes.js'
import { readPackageJson } from './package-json.js'
import type { ParseError } from 'jsonc-parser/lib/esm/main.js'
import type { IntentFsCache } from '../discovery/fs-cache.js'

function normalizeWorkspacePattern(pattern: string): string {
  return pattern.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
}

// Default sort is code-unit order: no ICU collator start-up (~7ms with
// localeCompare) and the same order on every machine.
function normalizeWorkspacePatterns(patterns: Array<string>): Array<string> {
  return [
    ...new Set(patterns.map(normalizeWorkspacePattern).filter(Boolean)),
  ].sort()
}

function parseWorkspacePatternList(
  value: unknown,
  fieldName: string,
): Array<string> | null {
  if (value === undefined || value === null) {
    return null
  }

  if (
    !Array.isArray(value) ||
    value.some((pattern) => typeof pattern !== 'string')
  ) {
    throw new TypeError(`${fieldName} must be an array of strings`)
  }

  return normalizeWorkspacePatterns(value)
}

function parseWorkspacePatternField(
  value: unknown,
  fieldName: string,
  nestedKey: string,
): Array<string> | null {
  if (value === undefined || value === null) {
    return null
  }

  if (Array.isArray(value)) {
    return parseWorkspacePatternList(value, fieldName)
  }

  if (isRecord(value)) {
    return parseWorkspacePatternList(
      value[nestedKey],
      `${fieldName}.${nestedKey}`,
    )
  }

  throw new TypeError(
    `${fieldName} must be an array of strings or an object with ${nestedKey}`,
  )
}

function hasWorkspaceManifest(dir: string): boolean {
  return (
    existsSync(join(dir, 'package.json')) ||
    existsSync(join(dir, 'deno.json')) ||
    existsSync(join(dir, 'deno.jsonc'))
  )
}

function readYamlFile(path: string): unknown {
  return parseYaml(readFileSync(path, 'utf8'))
}

function readJsoncFile(path: string): unknown {
  const errors: Array<ParseError> = []
  const value = parseJsonc(readFileSync(path, 'utf8'), errors, {
    allowTrailingComma: true,
  })

  if (errors.length > 0) {
    throw new SyntaxError(
      errors
        .map(
          (error) =>
            `JSONC parse error ${error.error} at offset ${error.offset}`,
        )
        .join('; '),
    )
  }

  return value
}

// A workspace file that cannot be read or parsed may declare the root whose
// manifest holds inherited policy. It stops the command, as an invalid policy
// manifest does, and is never read as "not a workspace".
function readWorkspaceConfig(
  path: string,
  read: (path: string) => unknown,
): unknown {
  try {
    return read(path)
  } catch (err: unknown) {
    const isParseError =
      err instanceof SyntaxError || err instanceof YAMLParseError
    const verb = isParseError ? 'parse' : 'read'
    const reason = errorMessage(err)
    throw new Error(
      `Failed to ${verb} workspace configuration from ${path}: ${reason}`,
    )
  }
}

function warnInvalidPatterns(path: string, err: unknown): void {
  const reason = errorMessage(err)
  console.error(
    `Warning: ignoring invalid workspace patterns in ${path}: ${reason}`,
  )
}

type WorkspacePatternSource = {
  fileName: string
  read?: (path: string) => unknown
  getPatterns: (config: unknown) => Array<string> | null
}

function denoWorkspaceSource(fileName: string): WorkspacePatternSource {
  return {
    fileName,
    read: readJsoncFile,
    getPatterns: (config) =>
      parseWorkspacePatternField(
        isRecord(config) ? config.workspace : undefined,
        `${fileName}#workspace`,
        'members',
      ),
  }
}

const workspacePatternSources: Array<WorkspacePatternSource> = [
  {
    fileName: 'pnpm-workspace.yaml',
    read: readYamlFile,
    getPatterns: (config) =>
      parseWorkspacePatternList(
        isRecord(config) ? config.packages : undefined,
        'pnpm-workspace.yaml#packages',
      ),
  },
  {
    fileName: 'package.json',
    getPatterns: (config) =>
      parseWorkspacePatternField(
        isRecord(config) ? config.workspaces : undefined,
        'package.json#workspaces',
        'packages',
      ),
  },
  denoWorkspaceSource('deno.json'),
  denoWorkspaceSource('deno.jsonc'),
]

const workspaceCaches = new WeakMap<
  IntentFsCache,
  {
    patterns: Map<string, Array<string> | null>
    roots: Map<string, string | null>
    packageDirs: Map<string, Array<string>>
  }
>()

function workspaceCache(fsCache?: IntentFsCache) {
  if (!fsCache) return undefined
  let cache = workspaceCaches.get(fsCache)
  if (!cache) {
    cache = { patterns: new Map(), roots: new Map(), packageDirs: new Map() }
    workspaceCaches.set(fsCache, cache)
  }
  return cache
}

export function readWorkspacePatterns(
  root: string,
  fsCache?: IntentFsCache,
): Array<string> | null {
  const cache = workspaceCache(fsCache)?.patterns
  const cached = cache?.get(root)
  if (cached !== undefined) return cached
  for (const source of workspacePatternSources) {
    const path = join(root, source.fileName)
    let read = source.read

    // An unreadable ancestor may own inherited policy. Never turn it into
    // a cached "no workspace" result, even when a child has its own allowlist.
    if (!read) {
      if (!lstatSync(path, { throwIfNoEntry: false })) continue
      const packageJson = readPackageJson(root, fsCache)
      read = () => packageJson
    } else if (!existsSync(path)) {
      continue
    }

    const config = readWorkspaceConfig(path, read)
    try {
      const patterns = source.getPatterns(config)
      if (patterns) {
        cache?.set(root, patterns)
        return patterns
      }
    } catch (err: unknown) {
      warnInvalidPatterns(path, err)
    }
  }

  cache?.set(root, null)
  return null
}

export function findWorkspacePackages(
  root: string,
  fsCache?: IntentFsCache,
): Array<string> {
  const cache = workspaceCache(fsCache)?.packageDirs
  const cached = cache?.get(root)
  if (cached !== undefined) return cached
  const patterns = readWorkspacePatterns(root, fsCache)
  const packageDirs = patterns ? resolveWorkspacePackages(root, patterns) : []
  cache?.set(root, packageDirs)
  return packageDirs
}

export function resolveWorkspacePackages(
  root: string,
  patterns: Array<string>,
): Array<string> {
  const includedDirs = new Set<string>()
  const excludedDirs = new Set<string>()

  for (const pattern of normalizeWorkspacePatterns(patterns)) {
    if (pattern.startsWith('!')) {
      resolveWorkspacePatternSegments(
        root,
        pattern.slice(1).split('/'),
        excludedDirs,
      )
      continue
    }

    resolveWorkspacePatternSegments(root, pattern.split('/'), includedDirs)
  }

  return [...includedDirs].filter((dir) => !excludedDirs.has(dir)).sort()
}

/** Recursively matches path segments: `*` matches one level, `**` matches zero or more levels, and a segment with `*` inside it (`lib-*`) matches by name. */
function resolveWorkspacePatternSegments(
  dir: string,
  segments: Array<string>,
  result: Set<string>,
): void {
  if (segments.length === 0) {
    if (hasWorkspaceManifest(dir)) {
      result.add(dir)
    }
    return
  }

  const segment = segments[0]!
  const remainingSegments = segments.slice(1)

  if (segment === '**') {
    resolveWorkspacePatternSegments(dir, remainingSegments, result)
    for (const childDir of readChildDirectories(dir)) {
      resolveWorkspacePatternSegments(childDir, segments, result)
    }
    return
  }

  if (segment === '*') {
    for (const childDir of readChildDirectories(dir)) {
      resolveWorkspacePatternSegments(childDir, remainingSegments, result)
    }
    return
  }

  if (segment.includes('*')) {
    const matchesName = compileWildcardPattern(segment)
    for (const childDir of readChildDirectories(dir)) {
      if (matchesName(basename(childDir))) {
        resolveWorkspacePatternSegments(childDir, remainingSegments, result)
      }
    }
    return
  }

  const nextDir = join(dir, segment)
  if (!existsSync(nextDir)) {
    return
  }

  resolveWorkspacePatternSegments(nextDir, remainingSegments, result)
}

function readChildDirectories(dir: string): Array<string> {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          entry.name !== 'node_modules' &&
          !entry.name.startsWith('.'),
      )
      .map((entry) => join(dir, entry.name))
  } catch (err: unknown) {
    console.error(
      `Warning: could not read directory ${dir}: ${errorMessage(err)}`,
    )
    return []
  }
}

export function findWorkspaceRoot(
  start: string,
  fsCache?: IntentFsCache,
): string | null {
  const cache = workspaceCache(fsCache)?.roots
  let dir = start
  let prev: string | undefined
  const visited: Array<string> = []

  while (dir !== prev) {
    const cached = cache?.get(dir)
    if (cached !== undefined) {
      for (const visitedDir of visited) cache?.set(visitedDir, cached)
      return cached
    }
    visited.push(dir)
    if (readWorkspacePatterns(dir, fsCache)) {
      for (const visitedDir of visited) cache?.set(visitedDir, dir)
      return dir
    }

    // Both a checkout directory and a worktree .git file bound ancestry.
    // Check this directory's manifest first so root policy still applies.
    if (existsSync(join(dir, '.git'))) break

    prev = dir
    dir = dirname(dir)
  }

  for (const visitedDir of visited) cache?.set(visitedDir, null)
  return null
}

export function findPackagesWithSkills(
  root: string,
  fsCache?: IntentFsCache,
): Array<string> {
  return findWorkspacePackages(root, fsCache).filter((dir) => {
    const skillsDir = join(dir, 'skills')
    return hasAnySkillFile(skillsDir)
  })
}
