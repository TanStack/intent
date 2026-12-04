import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { resolveProjectContext } from '../core/project-context.js'
import { createIntentFsCache } from '../discovery/fs-cache.js'
import { recordNames, runGit } from '../maintainer/project.js'
import { parseFrontmatterResult } from '../shared/frontmatter.js'
import { errorMessage, isRecord } from '../shared/guards.js'
import { isDefaultSkillPath } from '../shared/paths.js'
import type { FrontmatterResult } from '../shared/frontmatter.js'

type Snapshot = Record<string, string | null>
type Outcome = 'updated' | 'no-change' | 'out-of-scope' | 'unresolved'

interface ReviewItem {
  id: string
  kind: 'skill' | 'source' | 'planning'
  path: string
  fingerprint: string
  snapshot: Snapshot
  changedFiles: Array<string>
  problems: Array<string>
  outcome?: Outcome
  reason?: string
  evidence?: Array<string>
}

export interface ReviewReport {
  schemaVersion: 1
  root: string
  head: string
  base: string
  recording: {
    outcomes: Array<Exclude<Outcome, 'unresolved'>>
    planningOutcomes: Array<Exclude<Outcome, 'unresolved' | 'out-of-scope'>>
    required: ['outcome', 'reason', 'evidence']
    command: string
  }
  items: Array<ReviewItem>
}

// Tells an agent reading the JSON what a completed item needs, so the
// vocabulary does not live only in the packaged authoring procedure.
const recording: ReviewReport['recording'] = {
  outcomes: ['updated', 'no-change', 'out-of-scope'],
  planningOutcomes: ['updated', 'no-change'],
  required: ['outcome', 'reason', 'evidence'],
  command: 'intent maintainer review --record .intent/review.json',
}

interface ReviewRecord {
  fingerprint: string
  snapshot: Snapshot
  head: string
  outcome: Exclude<Outcome, 'unresolved'>
  reason: string
  evidence: Array<string>
}

interface ReviewState {
  schemaVersion: 1
  baseline: string
  items: Record<string, ReviewRecord>
}

const statePath = '.intent/review-state.json'
const dependencyExclude = ':(top,exclude,glob)**/node_modules/**'
// Files Intent writes or that never carry library guidance. Skills that map
// one of these paths in `sources` still track it; the list only stops the
// paths from surfacing as unmapped changes.
const defaultReviewIgnore = [
  '.intent/**',
  'AGENTS.md',
  'CLAUDE.md',
  '.cursorrules',
  '.github/copilot-instructions.md',
  '.github/workflows/check-skills.yml',
  '.claude-plugin/**',
  '.cursor-plugin/**',
  '**/package.json',
  'pnpm-lock.yaml',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
]
const digest = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex')
const sorted = (values: Iterable<string>) => [...new Set(values)].sort()
const splitPaths = (value: string) => value.split('\0').filter(Boolean)

function normalizedSnapshot(value: Snapshot): Record<string, string> {
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => entry[1] !== null,
    ),
  )
}

function reviewFingerprint(
  id: string,
  value: Snapshot,
  problems: Array<string>,
): string {
  return digest(JSON.stringify([id, normalizedSnapshot(value), problems]))
}

function legacyReviewFingerprint(
  id: string,
  value: Snapshot,
  problems: Array<string>,
): string {
  return digest(JSON.stringify([id, value, problems]))
}

export function git(root: string, args: Array<string>): string {
  return runGit(root, args, ['ignore', 'pipe', 'pipe'])
}

function revision(root: string, ref: string): string {
  try {
    return git(root, [
      'rev-parse',
      '--verify',
      '--end-of-options',
      `${ref}^{commit}`,
    ]).trim()
  } catch {
    throw new Error(
      `Cannot resolve review base ${JSON.stringify(ref)}. Fetch the referenced history, or create a report with an available commit using intent maintainer review --base <commit> --json, resolve every item, and record it with intent maintainer review --record <report.json> to adopt that commit as the new baseline.`,
    )
  }
}

function hasRevision(root: string, ref: string): boolean {
  try {
    revision(root, ref)
    return true
  } catch {
    return false
  }
}

// The commit that first added each path, in one Git call. Uncommitted paths
// are absent from the result.
function introducingCommits(
  root: string,
  paths: Array<string>,
): Map<string, string> {
  const introduced = new Map<string, string>()
  if (paths.length === 0) return introduced
  let commit = ''
  for (const line of git(root, [
    'log',
    '--diff-filter=A',
    '--format=%H',
    '--name-only',
    '-z',
    '--',
    ...paths,
  ]).split('\0')) {
    // With -z, each commit hash is followed by a newline and then its paths.
    for (const entry of line.split('\n').filter(Boolean)) {
      if (/^[a-f0-9]{40,64}$/.test(entry)) commit = entry
      else introduced.set(entry, commit) // later lines are older; the last write wins
    }
  }
  return introduced
}

function validatePath(path: string): void {
  const parts = path.split('/')
  if (
    parts.some((part) => part === '..' || part === '' || part === '.') ||
    path.includes('\\') ||
    path.includes('\0')
  ) {
    throw new Error(`Unsafe repository path: ${JSON.stringify(path)}`)
  }
}

export function safePath(root: string, path: string): string {
  validatePath(path)
  const parts = path.split('/')
  let current = root
  for (const part of parts) {
    current = join(current, part)
    try {
      if (lstatSync(current).isSymbolicLink())
        throw new Error(`Cannot review symbolic link: ${JSON.stringify(path)}`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return current
}

// An instruction file may be a link to another one (`AGENTS.md` to
// `CLAUDE.md`). The target is listed and checked itself, so the link is not
// treated as a second copy of the guidance.
function isSymbolicLinkFile(root: string, path: string): boolean {
  try {
    return lstatSync(join(root, path)).isSymbolicLink()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return false
  }
}

function isHash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

interface ReviewEvidence {
  reason: string
  evidence: Array<string>
}

// A single evidence string is accepted and read as a one-entry list. The
// input is never changed: a report may be frozen, and a check must not alter
// what it checks.
function parseEvidence(value: Record<string, unknown>): ReviewEvidence | null {
  const evidence =
    typeof value.evidence === 'string' ? [value.evidence] : value.evidence
  if (typeof value.reason !== 'string' || value.reason.trim().length === 0)
    return null
  if (!Array.isArray(evidence) || evidence.length === 0) return null
  const entries: Array<string> = []
  for (const entry of evidence) {
    if (typeof entry !== 'string' || entry.trim().length === 0) return null
    entries.push(entry)
  }
  return { reason: value.reason, evidence: entries }
}

function resolvedOutcome(value: unknown): value is ReviewRecord['outcome'] {
  return (
    value === 'updated' || value === 'no-change' || value === 'out-of-scope'
  )
}

function isSnapshot(value: unknown): value is Snapshot {
  return (
    isRecord(value) &&
    Object.values(value).every((hash) => hash === null || isHash(hash))
  )
}

function parseReviewRecord(value: unknown): ReviewRecord | null {
  if (
    !isRecord(value) ||
    !isHash(value.fingerprint) ||
    !isSnapshot(value.snapshot) ||
    typeof value.head !== 'string' ||
    !/^[a-f0-9]{40,64}$/.test(value.head) ||
    !resolvedOutcome(value.outcome)
  )
    return null
  const proof = parseEvidence(value)
  if (proof === null) return null
  return {
    fingerprint: value.fingerprint,
    snapshot: value.snapshot,
    head: value.head,
    outcome: value.outcome,
    reason: proof.reason,
    evidence: proof.evidence,
  }
}

function isReviewState(value: unknown): value is ReviewState {
  return (
    isRecord(value) &&
    value.schemaVersion === 1 &&
    typeof value.baseline === 'string' &&
    /^[a-f0-9]{40,64}$/.test(value.baseline) &&
    isRecord(value.items)
  )
}

export function readState(root: string): {
  state: ReviewState | null
  content: string | null
} {
  const path = safePath(root, statePath)
  if (!existsSync(path)) return { state: null, content: null }
  const content = readFileSync(path, 'utf8')
  const invalid = (reason: string) =>
    new Error(
      `Invalid review state at ${statePath}: ${reason}. Restore or repair it before recording another review.`,
    )
  let value: unknown
  try {
    value = JSON.parse(content)
  } catch (error) {
    throw invalid(`not valid JSON (${errorMessage(error)})`)
  }
  if (!isReviewState(value))
    throw invalid(
      'expected schemaVersion 1, a baseline commit and an items object',
    )
  const entries: Array<[string, ReviewRecord]> = []
  for (const [id, entry] of Object.entries<unknown>(value.items)) {
    const record = parseReviewRecord(entry)
    if (record === null)
      throw invalid(
        `record ${JSON.stringify(id)} needs a fingerprint, a snapshot of hashes, a head commit, an outcome, a reason and evidence`,
      )
    for (const snapshotPath of Object.keys(record.snapshot)) {
      try {
        validatePath(snapshotPath)
      } catch (error) {
        throw invalid(`record ${JSON.stringify(id)}: ${errorMessage(error)}`)
      }
    }
    if (
      record.fingerprint !== reviewFingerprint(id, record.snapshot, []) &&
      record.fingerprint !== legacyReviewFingerprint(id, record.snapshot, [])
    )
      throw invalid(
        `record ${JSON.stringify(id)} does not match its recorded snapshot`,
      )
    entries.push([id, record])
  }
  const state: ReviewState = {
    schemaVersion: 1,
    baseline: value.baseline,
    items: Object.fromEntries(entries),
  }
  return { state, content }
}

function repositoryName(value: unknown): string | undefined {
  if (isRecord(value)) return repositoryName(value.url)
  if (typeof value !== 'string') return undefined
  let path = value
  if (value.startsWith('git@github.com:')) {
    path = value.slice('git@github.com:'.length)
  } else if (value.includes('://')) {
    try {
      const url = new URL(value)
      if (url.hostname !== 'github.com') return undefined
      path = url.pathname.slice(1)
    } catch {
      return undefined
    }
  } else if (value.startsWith('github:')) {
    path = value.slice('github:'.length)
  }
  return path.match(/^([^/:\s]+\/[^/:\s]+?)(?:\.git)?\/?$/)?.[1]?.toLowerCase()
}

function repositoryNames(root: string): Set<string> {
  const names = new Set<string>()
  try {
    const name = repositoryName(
      git(root, ['config', '--get', 'remote.origin.url']).trim(),
    )
    if (name) names.add(name)
  } catch {
    /* A local repository need not have a remote. */
  }
  try {
    const manifest: unknown = JSON.parse(
      readFileSync(safePath(root, 'package.json'), 'utf8'),
    )
    const name = isRecord(manifest)
      ? repositoryName(manifest.repository)
      : undefined
    if (name) names.add(name)
  } catch {
    /* Plain package-relative sources do not need repository metadata. */
  }
  return names
}

function sourcePattern(
  source: string,
  packageDir: string,
  names: Set<string>,
  files: Set<string>,
): string {
  const colon = source.indexOf(':')
  let path = source
  if (colon >= 0) {
    if (!names.has(source.slice(0, colon).toLowerCase()))
      throw new Error(`Source belongs to an unverified repository: ${source}`)
    path = source.slice(colon + 1)
  } else if (packageDir) {
    path = `${packageDir}/${source}`
  }
  const pattern = globPattern(path, source, 'source')
  // A Git glob cannot escape `[`, so `src/routes/[id].ts` would also match
  // `src/routes/i.ts`. A source that names an existing file means that file.
  return files.has(path) ? `:(top,literal)${path}` : pattern
}

function globPattern(path: string, label: string, kind: string): string {
  if (
    !path ||
    path.startsWith('/') ||
    path.includes('\\') ||
    path.includes('\0') ||
    path.includes(':') ||
    path.split('/').some((part) => part === '..' || part === '.' || part === '')
  ) {
    throw new Error(`Unsupported ${kind} path: ${label}`)
  }
  // Git owns glob matching; braces and extglobs are not Git pathspec syntax.
  if (/[{}]/.test(path) || /[!+@?*]\(/.test(path))
    throw new Error(
      `Unsupported ${kind} glob: ${label}. Use Git glob syntax (*, ?, [], **).`,
    )
  return `:(top,glob)${path}`
}

export function reviewIgnorePatterns(
  tree: Record<string, unknown>,
  path: string,
) {
  if (tree.review === undefined) return []
  const ignore = isRecord(tree.review) ? tree.review.ignore : undefined
  if (
    !isRecord(tree.review) ||
    (ignore !== undefined &&
      (!Array.isArray(ignore) ||
        ignore.some((entry) => typeof entry !== 'string' || !entry.trim())))
  )
    throw new Error(
      `Invalid review.ignore in ${path}: expected an array of Git glob patterns.`,
    )
  return ((ignore ?? []) as Array<string>).map((pattern) =>
    globPattern(pattern, pattern, 'review.ignore'),
  )
}

export function createReview(cwd: string, baseRef?: string): ReviewReport {
  let root: string
  try {
    // Git prints forward slashes on every platform; normalize so the root
    // compares equal to paths built with node:path (backslashes on Windows).
    root = resolve(git(resolve(cwd), ['rev-parse', '--show-toplevel']).trim())
  } catch (error) {
    // Spawning also fails with ENOENT when the directory itself is missing.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && existsSync(cwd))
      throw new Error('Git was not found. Install Git and put it on PATH.')
    throw new Error(
      'Skill review requires a Git working tree with an initial commit.',
    )
  }
  let head: string
  try {
    head = revision(root, 'HEAD')
  } catch {
    throw new Error(
      'This repository has no commits yet. Make an initial commit before reviewing skills.',
    )
  }
  if (git(root, ['ls-files', '--unmerged', '-z']))
    throw new Error('Resolve Git conflicts before reviewing skills.')
  const { state } = readState(root)
  const base = revision(root, baseRef ?? state?.baseline ?? head)
  const list = (patterns: Array<string> = []) =>
    splitPaths(
      git(root, [
        'ls-files',
        '--cached',
        '--others',
        '--exclude-standard',
        '-z',
        '--',
        dependencyExclude,
        ...patterns,
      ]),
    )
  const diff = (patterns: Array<string> = [], from = base) =>
    splitPaths(
      git(root, [
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--no-renames',
        '--name-only',
        '-z',
        from,
        '--',
        ...patterns,
        dependencyExclude,
      ]),
    )
  const files = sorted(list())
  const fileSet = new Set(files)
  const untracked = splitPaths(
    git(root, [
      'ls-files',
      '--others',
      '--exclude-standard',
      '-z',
      '--',
      dependencyExclude,
    ]),
  )
  const changed = sorted([...diff(), ...untracked])
  const changedSet = new Set(changed)
  const fsCache = createIntentFsCache()
  const names = repositoryNames(root)
  const covered = new Set<string>()
  const items: Array<ReviewItem> = []
  let introduced: Map<string, string> | undefined
  const hashes = new Map<string, string | null>()
  const sourceMatches = new Map<string, Array<string>>()
  // Listing every change since a commit takes no path arguments, so a skill
  // with thousands of source files cannot overflow the command line, and
  // skills introduced in one commit share a single query.
  const changedByCommit = new Map<string, Set<string>>()
  function changedSince(commit: string): Set<string> {
    const cached = changedByCommit.get(commit)
    if (cached !== undefined) return cached
    const files = new Set([...diff([], commit), ...untracked])
    changedByCommit.set(commit, files)
    return files
  }
  function fileHash(path: string): string | null {
    const cached = hashes.get(path)
    if (cached !== undefined) return cached
    const absolute = safePath(root, path)
    let hash: string | null = null
    try {
      if (!lstatSync(absolute).isFile())
        throw new Error(`Cannot review non-file: ${JSON.stringify(path)}`)
      hash = digest(readFileSync(absolute))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    hashes.set(path, hash)
    return hash
  }
  function add(
    kind: ReviewItem['kind'],
    path: string,
    paths: Array<string>,
    problems: Array<string>,
  ) {
    const id = `${kind}:${path}`
    const current: Snapshot = Object.fromEntries(
      sorted(paths).map((file) => {
        try {
          return [file, fileHash(file)]
        } catch (error) {
          problems.push(errorMessage(error))
          return [file, null]
        }
      }),
    )
    const previous = state?.items[id]
    const fingerprint = reviewFingerprint(id, current, problems)
    if (
      previous &&
      reviewFingerprint(id, previous.snapshot, problems) === fingerprint &&
      problems.length === 0
    )
      return
    // An item without a recorded review has no baseline of its own, and the
    // repository baseline (HEAD when none is recorded) hides source changes
    // made since its guidance was written. Compare it with the commit that
    // introduced the guidance instead, unless the caller chose a base.
    let changedSinceIntroduced: Set<string> | undefined
    if (!previous && baseRef === undefined && kind !== 'source') {
      const anchor = kind === 'planning' ? `${path}/skill_tree.yaml` : path
      introduced ??= introducingCommits(root, [
        ...skillFiles,
        ...existingArtifactDirs.map((dir) => `${dir}/skill_tree.yaml`),
      ])
      const introducedAt = introduced.get(anchor)
      if (introducedAt !== undefined && introducedAt !== base)
        changedSinceIntroduced = changedSince(introducedAt)
    }
    const changedFiles = sorted([
      ...Object.keys(current),
      ...Object.keys(previous?.snapshot ?? {}),
    ]).filter((file) =>
      previous
        ? (current[file] ?? null) !== (previous.snapshot[file] ?? null)
        : (changedSinceIntroduced?.has(file) ?? changedSet.has(file)),
    )
    items.push({
      id,
      kind,
      path,
      fingerprint,
      snapshot: current,
      changedFiles,
      problems,
    })
  }
  const existingArtifactDirs = sorted([
    ...files
      .filter((path) => recordNames.includes(basename(path)))
      .map((path) => dirname(path)),
    ...Object.keys(state?.items ?? {})
      .filter((id) => id.startsWith('planning:'))
      .map((id) => id.slice('planning:'.length)),
  ])
  const customRoots = existingArtifactDirs
    .filter((dir) => basename(dir) === '_artifacts')
    .map((dir) => dirname(dir))
    .filter((dir) => dir !== '.' && !fileSet.has(`${dir}/package.json`))
  const declaredSkills = new Set<string>()
  const treeIgnorePatterns: Array<string> = []
  for (const dir of existingArtifactDirs) {
    const treePath = join(dir, 'skill_tree.yaml').replaceAll('\\', '/')
    let tree: unknown
    try {
      tree = parseYaml(readFileSync(safePath(root, treePath), 'utf8'))
    } catch {
      // Missing or invalid trees remain unresolved in planning validation below.
      continue
    }
    if (!isRecord(tree)) continue
    treeIgnorePatterns.push(...reviewIgnorePatterns(tree, treePath))
    if (Array.isArray(tree.skills)) {
      for (const entry of tree.skills) {
        if (!isRecord(entry) || typeof entry.path !== 'string') continue
        declaredSkills.add(
          typeof entry.package === 'string'
            ? `${entry.package}/${entry.path}`
            : entry.path,
        )
      }
    }
  }
  const ignorePatterns = [
    ...defaultReviewIgnore.map((pattern) =>
      globPattern(pattern, pattern, 'review.ignore'),
    ),
    ...treeIgnorePatterns,
  ]
  // Query Git for ignored paths only when an uncovered change needs classifying.
  let ignored: Set<string> | undefined
  const isIgnored = (path: string) => {
    ignored ??= new Set([...list(ignorePatterns), ...diff(ignorePatterns)])
    return ignored.has(path)
  }
  const treeIgnored = new Set(
    treeIgnorePatterns.length > 0 ? list(treeIgnorePatterns) : [],
  )
  const skillFiles = files.filter(
    (path) =>
      basename(path) === 'SKILL.md' &&
      ((!treeIgnored.has(path) &&
        ((/(^|\/)skills\//.test(path) && isDefaultSkillPath(path)) ||
          customRoots.some((dir) => path.startsWith(`${dir}/`)))) ||
        declaredSkills.has(path) ||
        state?.items[`skill:${path}`]),
  )
  for (const file of skillFiles) {
    const problems: Array<string> = []
    const skillDir = dirname(file)
    const guidanceFiles = files.filter(
      (path) =>
        (skillDir === '.' || path.startsWith(`${skillDir}/`)) &&
        !path.startsWith('.intent/'),
    )
    let parsedFrontmatter: FrontmatterResult
    let skillHash: string | null
    try {
      skillHash = fileHash(file)
      if (skillHash === null) continue
      parsedFrontmatter = parseFrontmatterResult(safePath(root, file))
    } catch (error) {
      add('skill', file, [file], [errorMessage(error)])
      continue
    }
    const { frontmatter, error: frontmatterError } = parsedFrontmatter
    const sources = frontmatter?.sources
    const sourceFiles: Array<string> = []
    const recordedSkill = state?.items[`skill:${file}`]
    const sourceMappingWasRecorded = recordedSkill?.snapshot[file] === skillHash
    if (frontmatterError !== null)
      problems.push(`Invalid frontmatter in ${file}: ${frontmatterError}`)
    else if (!Array.isArray(sources) || sources.length === 0)
      problems.push(
        'No source paths declared. Add the evidence used to author this skill.',
      )
    else {
      const { packageRoot } = resolveProjectContext({
        cwd: root,
        targetPath: safePath(root, file),
        fsCache,
      })
      const packageDir = relative(root, packageRoot ?? root).replaceAll(
        '\\',
        '/',
      )
      for (const source of sources) {
        try {
          if (typeof source !== 'string')
            throw new Error('Source entries must be strings.')
          const pattern = sourcePattern(source, packageDir, names, fileSet)
          let matches = sourceMatches.get(pattern)
          if (matches === undefined) {
            matches = sorted([...list([pattern]), ...diff([pattern])])
            sourceMatches.set(pattern, matches)
          }
          if (matches.length === 0 && !sourceMappingWasRecorded)
            throw new Error(`Source matched no available files: ${source}`)
          sourceFiles.push(...matches)
        } catch (error) {
          problems.push(errorMessage(error))
        }
      }
    }
    for (const path of [...sourceFiles, ...guidanceFiles]) covered.add(path)
    add('skill', file, [...sourceFiles, ...guidanceFiles], problems)
  }
  const hasMaintainerGuidance = [
    'AGENTS.md',
    'CLAUDE.md',
    '.cursorrules',
    '.github/copilot-instructions.md',
  ].some(
    (path) =>
      fileSet.has(path) &&
      !isSymbolicLinkFile(root, path) &&
      fileHash(path) !== null &&
      readFileSync(safePath(root, path), 'utf8').includes(
        '<!-- intent-maintainer:start -->',
      ),
  )
  if (existingArtifactDirs.length || hasMaintainerGuidance) {
    const dirs = existingArtifactDirs.length
      ? existingArtifactDirs
      : [
          resolveProjectContext({ cwd: root, fsCache }).isMonorepo
            ? '_artifacts'
            : 'skills/_artifacts',
        ]
    for (const dir of dirs) {
      const paths = recordNames.map((name) =>
        join(dir, name).replaceAll('\\', '/'),
      )
      const problems: Array<string> = []
      for (const path of paths) {
        try {
          if (!fileSet.has(path)) {
            problems.push(
              existsSync(safePath(root, path))
                ? `Planning record must be visible to Git: ${path}`
                : `Missing required planning record: ${path}`,
            )
            continue
          }
          if (fileHash(path) === null) {
            problems.push(`Missing required planning record: ${path}`)
            continue
          }
          const content = readFileSync(safePath(root, path), 'utf8')
          if (!content.trim()) {
            problems.push(`Planning record is empty: ${path}`)
          } else if (path.endsWith('.yaml')) {
            const parsed: unknown = parseYaml(content)
            if (!isRecord(parsed) || !Array.isArray(parsed.skills))
              problems.push(
                `Planning record requires an object with a skills array: ${path}`,
              )
          }
        } catch (error) {
          problems.push(`${path}: ${errorMessage(error)}`)
        }
      }
      // The shared record must be reviewed again when its source or guidance changes.
      add(
        'planning',
        dir,
        [
          ...covered,
          ...skillFiles,
          ...paths.filter((path) => fileSet.has(path)),
        ],
        problems,
      )
      for (const path of paths) covered.add(path)
    }
  }
  for (const path of changed) {
    if (covered.has(path) || isIgnored(path)) continue
    add('source', path, [path], [])
  }
  for (const id of Object.keys(state?.items ?? {})) {
    if (!id.startsWith('skill:')) continue
    const path = id.slice('skill:'.length)
    if (fileSet.has(path)) continue
    if (fileHash(path) === null && !changedSet.has(path)) {
      add('source', path, [path], [])
    }
  }
  return { schemaVersion: 1, root, head, base, recording, items }
}

// Record one outcome for every pending item in a single command. The
// evidence is the reviewed revision and the files each item changed, so the
// record says what was looked at without asking the maintainer to type it.
export function recordPendingReview(
  cwd: string,
  baseRef: string | undefined,
  outcome: 'no-change' | 'updated',
  reason: string,
): number {
  if (!reason.trim()) throw new Error(`--${outcome} needs a reason.`)
  const report = createReview(cwd, baseRef)
  if (report.items.length === 0) throw new Error('Nothing is pending review.')
  for (const item of report.items) {
    item.outcome = outcome
    item.reason = reason.trim()
    item.evidence = [
      `${item.changedFiles.length ? `Changed: ${item.changedFiles.join(', ')}` : 'No changed files'} at ${report.head}`,
    ]
  }
  return recordReview(cwd, report)
}

export function recordReview(cwd: string, input: unknown): number {
  if (
    !isRecord(input) ||
    input.schemaVersion !== 1 ||
    typeof input.base !== 'string' ||
    !Array.isArray(input.items)
  )
    throw new Error(
      'Expected an intent maintainer review --json report with annotated outcomes.',
    )
  const current = createReview(cwd, input.base)
  if (input.root !== current.root)
    throw new Error('This review report belongs to a different working tree.')
  const { state, content } = readState(current.root)
  const recordedBaselineIsAvailable =
    state === null || hasRevision(current.root, state.baseline)
  const records: Record<string, ReviewRecord> = { ...state?.items }
  const seen = new Set<string>()
  let count = 0
  for (const value of input.items) {
    if (!isRecord(value) || typeof value.id !== 'string' || seen.has(value.id))
      throw new Error('Invalid or duplicate review item.')
    seen.add(value.id)
    if (value.outcome === undefined || value.outcome === 'unresolved') continue
    const proof = parseEvidence(value)
    if (!resolvedOutcome(value.outcome) || proof === null)
      throw new Error(
        `Review ${value.id} requires a supported outcome, reason and evidence.`,
      )
    const item = current.items.find((entry) => entry.id === value.id)
    if (!item || item.fingerprint !== value.fingerprint)
      throw new Error(
        `Review ${value.id} changed since this report. Run intent maintainer review --json again after editing.`,
      )
    if (item.problems.length > 0)
      throw new Error(
        item.kind === 'planning'
          ? `Review ${value.id} has unresolved planning records. Restore or repair the reported documents before recording it.`
          : `Review ${value.id} has unresolved source evidence. Fix the source mapping before recording it.`,
      )
    if (item.kind === 'planning' && value.outcome === 'out-of-scope')
      throw new Error(
        'Planning records require updated or no-change with evidence.',
      )
    records[item.id] = {
      fingerprint: item.fingerprint,
      snapshot: item.snapshot,
      head: current.head,
      outcome: value.outcome,
      reason: proof.reason,
      evidence: proof.evidence,
    }
    count++
  }
  const reanchorBaseline =
    state !== null &&
    !recordedBaselineIsAvailable &&
    current.base !== state.baseline &&
    current.items.every(
      (item) => records[item.id]?.fingerprint === item.fingerprint,
    )
  if (count === 0 && !reanchorBaseline) return 0
  const path = safePath(current.root, statePath)
  mkdirSync(dirname(path), { recursive: true })
  const lock = `${path}.lock`
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(lock, '', { flag: 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    throw new Error(
      `Another recording holds ${statePath}.lock. If no recording is running, remove the stale lock and retry with a fresh report.`,
    )
  }
  let temporaryCreated = false
  try {
    if (readState(current.root).content !== content)
      throw new Error(
        'Review state changed while recording. Retry with a fresh report.',
      )
    const next: ReviewState = {
      schemaVersion: 1,
      baseline: reanchorBaseline
        ? current.base
        : (state?.baseline ?? current.base),
      items: records,
    }
    const descriptor = openSync(temporary, 'wx')
    temporaryCreated = true
    try {
      writeFileSync(descriptor, `${JSON.stringify(next, null, 2)}\n`)
    } finally {
      closeSync(descriptor)
    }
    renameSync(temporary, path)
  } finally {
    try {
      if (temporaryCreated) rmSync(temporary, { force: true })
    } finally {
      rmSync(lock, { force: true })
    }
  }
  return count
}
