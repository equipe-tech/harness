import { constants } from 'node:os'
import { basename } from 'node:path'

import type { TerminalSize } from '@harness/contracts/user-terminal'
import { userShell } from '@harness/tools/user-shell'

import { endSession } from './terminal-session.ts'

const loginShells = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish'])

const drainTime = 100

export const shellEnvironment = (env: NodeJS.ProcessEnv, platform = process.platform) => ({
  ...env,
  ...(!env.LC_ALL &&
    !env.LC_CTYPE &&
    !env.LANG && { LANG: platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8' }),
  TERM: 'xterm-256color',
  COLORTERM: 'truecolor',
  TERM_PROGRAM: 'Harness',
})

type ShellLaunch = {
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  readonly size: TerminalSize
  readonly append: (output: string) => void
}

export const launchShell = ({ cwd, env, size, append }: ShellLaunch) => {
  const shell = userShell(env) ?? '/bin/sh'
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
  const drained = Promise.withResolvers<void>()

  const child = Bun.spawn(loginShells.has(basename(shell)) ? [shell, '-l'] : [shell], {
    cwd,
    env: shellEnvironment(env),
    detached: true,
    terminal: {
      ...size,
      name: 'xterm-256color',
      data: (_, data) => append(decoder.decode(data, { stream: true })),
      exit: () => drained.resolve(),
    },
  })

  const { terminal } = child

  if (!terminal) {
    child.kill('SIGKILL')

    throw new Error('The shell has no terminal.')
  }

  const running = () => child.exitCode === null && child.signalCode === null

  const endAll = () =>
    endSession(child.pid).catch(() => {
      if (running()) {
        child.kill('SIGKILL')
      }
    })

  const exited = child.exited.then(async (code) => {
    await endAll()

    await Promise.race([drained.promise, Bun.sleep(drainTime)])

    terminal.close()

    append(decoder.decode())

    const killed = child.signalCode

    return killed === null
      ? code
      : 128 + (typeof killed === 'number' ? killed : constants.signals[killed])
  })

  return {
    exited,
    write: (data: string) => {
      const accepts = running()

      if (accepts) {
        terminal.write(data)
      }

      return accepts
    },
    resize: ({ cols, rows }: TerminalSize) => {
      if (running()) {
        terminal.resize(cols, rows)
      }
    },
    close: async () => {
      if (running()) {
        await endAll()
      }

      await exited
    },
  }
}

export type Shell = ReturnType<typeof launchShell>
