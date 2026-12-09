import { ChildProcess } from 'effect/process'

export const gitHubHost = 'github.com'

export const gh = (
  command: string,
  args: ReadonlyArray<string>,
  output: 'stdout' | 'stderr',
  options: { readonly processGroup?: boolean } = {},
) =>
  ChildProcess.make(command, [...args], {
    extendEnv: true,
    env: { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GIT_TERMINAL_PROMPT: '0' },
    stdin: 'ignore',
    ...(output === 'stdout' ? { stderr: 'ignore' } : { stdout: 'ignore' }),
    detached: options.processGroup === true,
    killSignal: 'SIGKILL',
  })
