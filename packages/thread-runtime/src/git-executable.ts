import { realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'

interface DeveloperTools {
  readonly launcher: string
  readonly developerDirectory: string | undefined
  readonly selectedDirectory: string
  readonly xcodeSelect: string
  readonly xcrun: string
}

interface DirectGit {
  readonly path: string
  readonly launcherEnvironment: Readonly<Record<string, string>>
}

interface Lookup {
  readonly selection: string | undefined
  readonly stop: () => void
  git?: DirectGit | undefined
  callsBeforeRetry: number
}

const appleTools: DeveloperTools = {
  launcher: '/usr/bin/git',
  developerDirectory: process.env.DEVELOPER_DIR,
  selectedDirectory: '/var/db/xcode_select_link',
  xcodeSelect: '/usr/bin/xcode-select',
  xcrun: '/usr/bin/xcrun',
}

const failedLookupCalls = 50

type Probe = (
  command: Array<string>,
  options: { readonly env: NodeJS.ProcessEnv; readonly signal: AbortSignal },
) => Promise<string | undefined>

const runProbe: Probe = async (command, options) => {
  try {
    const child = Bun.spawn(command, {
      ...options,
      cwd: '/',
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
      killSignal: 'SIGKILL',
    })

    child.unref()

    const output = child.stdout.text()

    const code = await child.exited

    return code === 0 ? await output : undefined
  } catch {
    return undefined
  }
}

const resolvedDirectory = (directory: string) => {
  try {
    return realpathSync(directory)
  } catch {
    return undefined
  }
}

const findDirectGit = async (
  { developerDirectory, xcodeSelect, xcrun }: DeveloperTools,
  selection: string | undefined,
  probe: Probe,
  signal: AbortSignal,
): Promise<DirectGit | undefined> => {
  const printed = await probe([xcodeSelect, '--print-path'], { env: process.env, signal })

  if (printed === undefined) {
    return undefined
  }

  const directory = developerDirectory ?? printed.replace(/\n$/u, '')

  if (
    developerDirectory === undefined &&
    selection !== undefined &&
    resolvedDirectory(directory) !== selection
  ) {
    return undefined
  }

  const env: NodeJS.ProcessEnv = { ...process.env, DEVELOPER_DIR: directory }

  const [found, environment] = await Promise.all([
    probe([xcrun, '--find', 'git'], { env, signal }),
    probe([xcrun, '/usr/bin/env', '-0'], { env, signal }),
  ])

  const path = found?.replace(/\n$/u, '')

  if (path === undefined || !isAbsolute(path) || environment === undefined) {
    return undefined
  }

  const launcherEnvironment = Object.fromEntries(
    environment
      .split('\0')
      .filter(Boolean)
      .map((entry): [string, string] => {
        const separator = entry.indexOf('=')

        return [entry.slice(0, separator), entry.slice(separator + 1)]
      })
      .filter(([name, value]) => env[name] !== value),
  )

  return { path, launcherEnvironment }
}

const startLookup = (
  tools: DeveloperTools,
  selection: string | undefined,
  probe: Probe,
): Lookup => {
  const controller = new AbortController()
  const stop = () => controller.abort()
  const lookup: Lookup = { selection, stop, callsBeforeRetry: Infinity }

  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)])

  process.once('exit', stop)

  void findDirectGit(tools, selection, probe, signal).then((git) => {
    process.off('exit', stop)

    lookup.git = git

    lookup.callsBeforeRetry = git === undefined ? failedLookupCalls : Infinity
  })

  return lookup
}

export const makeGitSpawner = (tools: DeveloperTools | undefined, probe = runProbe) => {
  let lookup: Lookup | undefined

  const directGit = (installed: DeveloperTools) => {
    const selection = resolvedDirectory(installed.developerDirectory ?? installed.selectedDirectory)

    if (lookup === undefined || lookup.selection !== selection || lookup.callsBeforeRetry === 0) {
      lookup?.stop()

      lookup = startLookup(installed, selection, probe)
    }

    lookup.callsBeforeRetry -= 1

    return lookup.git
  }

  return <
    const In extends Bun.SpawnOptions.Writable,
    const Out extends Bun.SpawnOptions.Readable,
    const Err extends Bun.SpawnOptions.Readable,
  >(
    args: ReadonlyArray<string>,
    options: Bun.SpawnOptions.SpawnOptions<In, Out, Err> & { readonly cwd: string },
  ) => {
    const env = options.env ?? process.env
    const fromPath = () => Bun.spawn(['git', ...args], options)

    if (
      tools === undefined ||
      Bun.which('git', { cwd: options.cwd, PATH: env.PATH ?? '' }) !== tools.launcher
    ) {
      return fromPath()
    }

    const direct = directGit(tools)

    if (direct === undefined) {
      return fromPath()
    }

    try {
      return Bun.spawn([direct.path, ...args], {
        ...options,
        env: { ...env, ...direct.launcherEnvironment },
      })
    } catch {
      return fromPath()
    }
  }
}

export const spawnGit = makeGitSpawner(process.platform === 'darwin' ? appleTools : undefined)
