import { join } from 'node:path'
import { parse } from 'jsonc-parser'
import { createIntentFsCache } from '../discovery/fs-cache.js'
import { errorMessage, isRecord } from '../shared/guards.js'
import type { ParseError } from 'jsonc-parser'
import type { IntentFsCache } from '../discovery/fs-cache.js'

/**
 * Reads a project policy manifest, returning null only when the file is absent.
 * Unreadable or invalid manifests throw so failures cannot remove restrictions.
 */
export function readPackageJson(
  dir: string,
  fsCache = createIntentFsCache(),
): Record<string, unknown> | null {
  const filePath = join(dir, 'package.json')
  const { packageJson, error } = fsCache.readPackageJsonResult(dir)
  // `intent exclude add` and `intent install` edit this file as JSONC, so the
  // policy reader accepts what they accept. The cached read stays strict
  // because discovery reads other packages' manifests through it.
  if (error instanceof SyntaxError) return readJsoncManifest(filePath, fsCache)
  if (error) {
    if (
      (error as NodeJS.ErrnoException).code === 'ENOENT' &&
      !fsCache.getReadFs().lstatSync(filePath, { throwIfNoEntry: false })
    ) {
      return null
    }
    throw new Error(
      `Failed to read Intent policy from ${filePath}: ${errorMessage(error)}`,
    )
  }

  if (!packageJson) {
    throw new Error(
      `Invalid Intent policy manifest ${filePath}: expected a JSON object.`,
    )
  }

  return packageJson
}

function readJsoncManifest(
  filePath: string,
  fsCache: IntentFsCache,
): Record<string, unknown> {
  const errors: Array<ParseError> = []
  const source = fsCache.getReadFs().readFileSync(filePath, 'utf8')
  const parsed: unknown = parse(source, errors, { allowTrailingComma: true })
  if (errors.length > 0) {
    throw new Error(
      `Failed to parse Intent policy from ${filePath}: invalid JSON.`,
    )
  }
  if (!isRecord(parsed)) {
    throw new Error(
      `Invalid Intent policy manifest ${filePath}: expected a JSON object.`,
    )
  }
  return parsed
}
