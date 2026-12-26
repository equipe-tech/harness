import { constants, userInfo } from 'node:os'
import { basename, delimiter, resolve } from 'node:path'

import { ToolFailure } from '@harness/agent-loop/tool-registry'
import { Result } from 'effect'

type CommandLaunch = {
  readonly cmd: string
  readonly cwd: string
  readonly shell?: string
  readonly login?: boolean
  readonly tty?: boolean
  readonly stream_stdin?: boolean
  readonly syntaxOnly?: boolean
  readonly ripgrepDirectory: string | undefined
  readonly env: NodeJS.ProcessEnv
}

export type CommandExit =
  | { readonly _tag: 'Code'; readonly code: number }
  | { readonly _tag: 'Signal'; readonly signal: number }

export const exitCode = (exit: CommandExit) =>
  exit._tag === 'Code' ? exit.code : 128 + exit.signal

type Capture = {
  readonly drained: Promise<void>
  readonly write: (text: string) => Promise<void | ToolFailure>
  readonly close: () => Promise<void>
}

const userShell = (env: NodeJS.ProcessEnv) => {
  try {
    return env.SHELL || userInfo().shell || undefined
  } catch {
    return undefined
  }
}

const quote = (value: string) => `'${value.replaceAll("'", String.raw`'\''`)}'`

const posixShells = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh'])
const supportedShells = new Set([...posixShells, 'fish'])

const chooseShell = ({ shell, env }: CommandLaunch) => {
  if (shell) {
    return { shell: supportedShells.has(basename(shell)) ? shell : '/bin/sh', login: true }
  }

  const user = userShell(env)

  return user !== undefined && posixShells.has(basename(user))
    ? { shell: user, login: true }
    : { shell: '/bin/sh', login: false }
}

const commandArgs = (launch: CommandLaunch) => {
  const { cmd, ripgrepDirectory, env } = launch
  const { shell, login: loginByDefault } = chooseShell(launch)
  const login = launch.login ?? loginByDefault

  const executable = shell.includes('/')
    ? resolve(launch.cwd, shell)
    : Bun.which(shell, { PATH: env.PATH ?? '', cwd: launch.cwd })

  if (!executable) {
    throw new Error(`Shell not found: ${shell}`)
  }

  if (launch.syntaxOnly) {
    return [executable, '-nc', cmd]
  }

  const args = [executable, login ? '-lc' : '-c']

  if (ripgrepDirectory === undefined) {
    return [...args, cmd]
  }

  const directory = quote(ripgrepDirectory)

  const setup =
    basename(executable) === 'fish'
      ? `if test "$PATH[1]" != ${directory}; set -gx PATH ${directory} $PATH; end`
      : `case "\${PATH-}" in ${directory}|${directory}:*) ;; *) export PATH=${directory}\${PATH:+":$PATH"} ;; esac`

  return [...args, `${setup}\n${cmd}`]
}

const commandEnvironment = ({ env, ripgrepDirectory }: CommandLaunch) => ({
  ...env,
  PATH:
    ripgrepDirectory === undefined
      ? env.PATH
      : env.PATH
        ? `${ripgrepDirectory}${delimiter}${env.PATH}`
        : ripgrepDirectory,
  NO_COLOR: '1',
  TERM: 'dumb',
  LANG: 'C.UTF-8',
  LC_CTYPE: 'C.UTF-8',
  LC_ALL: 'C.UTF-8',
  COLORTERM: '',
  PAGER: 'cat',
  GIT_PAGER: 'cat',
  GH_PAGER: 'cat',
  CODEX_CI: '1',
})

const capturePipe = (stream: ReadableStream<Uint8Array>, append: (text: string) => void) => {
  const reader = stream.getReader()
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true })

  const drained = async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read()

        if (done) {
          break
        }

        append(decoder.decode(value, { stream: true }))
      }
    } finally {
      append(decoder.decode())
    }
  }

  return { drained: drained(), close: () => reader.cancel() }
}

const drainAfterExit = async (capture: Capture, drained: Promise<boolean>) => {
  const deadline = Promise.withResolvers<boolean>()
  const timeout = setTimeout(() => deadline.resolve(true), 100)

  try {
    if (!(await Promise.race([drained, deadline.promise]))) {
      throw new Error('Command output could not be read.')
    }
  } finally {
    clearTimeout(timeout)

    await capture.close()
  }
}

export const launchCommand = (launch: CommandLaunch, append: (text: string) => void) =>
  Result.try({
    try: () => {
      if (process.platform !== 'darwin' && process.platform !== 'linux') {
        throw new Error('Command tools require macOS or Linux.')
      }

      const args = commandArgs(launch)

      const options = {
        cwd: launch.cwd,
        env: commandEnvironment(launch),
        detached: true,
      }

      const terminalClosed = Promise.withResolvers<void>()
      const decoder = new TextDecoder('utf-8', { ignoreBOM: true })

      const child = launch.tty
        ? Bun.spawn(args, {
            ...options,
            terminal: {
              name: 'dumb',
              data: (_, data) => append(decoder.decode(data, { stream: true })),
              exit: () => terminalClosed.resolve(),
            },
          })
        : Bun.spawn(args, {
            ...options,
            stdin: launch.stream_stdin ? 'pipe' : 'ignore',
            stdout: 'pipe',
            stderr: 'pipe',
          })

      const terminal = child.terminal
      let capture: Capture

      if (terminal) {
        capture = {
          write: async (text) => {
            terminal.write(text)
          },
          close: async () => {
            terminal.close()

            terminalClosed.resolve()
          },
          drained: terminalClosed.promise.then(() => append(decoder.decode())),
        }
      } else {
        const stdin = child.stdin

        if (!child.stdout || !child.stderr) {
          child.kill('SIGKILL')

          throw new Error('Command pipes were not created.')
        }

        const stdout = capturePipe(child.stdout, append)
        const stderr = capturePipe(child.stderr, append)

        capture = {
          write: async (text) => {
            if (!stdin) {
              return new ToolFailure({
                message:
                  'This session started with stdin disabled. To send input, launch the command with stream_stdin: true or tty: true.',
              })
            }

            await stdin.write(text)

            await stdin.flush()
          },
          close: async () => {
            await Promise.all([
              Promise.resolve()
                .then(() => stdin?.end())
                .catch(() => undefined),
              stdout.close(),
              stderr.close(),
            ])
          },
          drained: Promise.all([stdout.drained, stderr.drained]).then(() => undefined),
        }
      }

      const signalGroup = (signal: 'SIGKILL' | 'SIGINT') => {
        try {
          process.kill(-child.pid, signal)
        } catch {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill(signal)
          }
        }
      }

      const drained = capture.drained.then(
        () => true,
        () => {
          signalGroup('SIGKILL')

          return false
        },
      )

      const exited = child.exited.then(async (code): Promise<CommandExit> => {
        signalGroup('SIGKILL')

        await drainAfterExit(capture, drained)

        const signal = child.signalCode

        return signal === null
          ? { _tag: 'Code', code }
          : {
              _tag: 'Signal',
              signal: typeof signal === 'number' ? signal : constants.signals[signal],
            }
      })

      return {
        pid: child.pid,
        exited,
        hasExited: () => child.exitCode !== null || child.signalCode !== null,
        resourceUsage: () => child.resourceUsage(),
        kill: () => signalGroup('SIGKILL'),
        write: (text: string) =>
          !terminal && text === '\u0003' ? signalGroup('SIGINT') : capture.write(text),
      }
    },
    catch: (error) =>
      new ToolFailure({
        message: `Cannot start command: ${error instanceof Error ? error.message : 'process launch failed'}`,
      }),
  })

export type CommandProcess = Result.Result.Success<ReturnType<typeof launchCommand>>
