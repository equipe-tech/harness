const checkVariables = new Set(['CI', 'HARNESS_FRESH_CHECKS', 'SELECT_BASE_SHA', 'VALIDATION_IPC'])

export const inheritedEnvironment = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !name.startsWith('GIT_') && !checkVariables.has(name),
  ),
)
