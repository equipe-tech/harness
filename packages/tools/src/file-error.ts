export const hasFileErrorCode = (error: unknown, code: string): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === code

export const fileErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)
