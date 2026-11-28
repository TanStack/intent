const CLI_FAILURE = Symbol('CliFailure')

type CliFailure = {
  readonly [CLI_FAILURE]: true
  message: string
}

// Not an Error: an expected user-facing failure needs no stack trace.
export function fail(message: string): never {
  throw { [CLI_FAILURE]: true as const, message } satisfies CliFailure
}

export function isCliFailure(value: unknown): value is CliFailure {
  return !!value && typeof value === 'object' && CLI_FAILURE in value
}
