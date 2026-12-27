import { userInfo } from 'node:os'

export const userShell = (env: NodeJS.ProcessEnv) => {
  try {
    return env.SHELL || userInfo().shell || undefined
  } catch {
    return undefined
  }
}
