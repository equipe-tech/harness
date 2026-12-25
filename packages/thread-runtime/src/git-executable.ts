import { realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'

interface DeveloperTools {
  readonly launcher: string
  readonly selected: string
  readonly xcodeSelect: string
  readonly xcrun: string
}

interface DirectGit {
  readonly path: string
  readonly launcherEnvironment: Readonly<Record<string, string>>
}

const appleTools: DeveloperTools = {
  launcher: '/usr/bin/git',
  selected: process.env.DEVELOPER_DIR ?? '/var/db/xcode_select_link',
  xcodeSelect: '/usr/bin/xcode-select',
  xcrun: '/usr/bin/xcrun',
}

type Probe = (command: Array<string>) => Promise<string | undefined>

const runProbe: Probe = async (command) => {
  try {
    const child = Bun.spawn(command, {
      cwd: '/',
      env: process.env,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
      timeout: 60_000,
      killSignal: 'SIGKILL',
    })

    const output = child.stdout.text()

    const code = await child.exited

    return code === 0 ? await output : undefined
  } catch {
    return undefined
  }
}

const findDirectGit = async (
  { xcodeSelect, xcrun }: DeveloperTools,
  probe: Probe,
): Promise<DirectGit | undefined> => {
  if ((await probe([xcodeSelect, '--print-path'])) === undefined) {
    return undefined
  }

  const [found, environment] = await Promise.all([
    probe([xcrun, '--find', 'git']),
    probe([xcrun, '/usr/bin/env', '-0']),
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
      .filter(([name, value]) => process.env[name] !== value),
  )

  return { path, launcherEnvironment }
}

const selectedTools = ({ selected }: DeveloperTools) => {
  try {
    return realpathSync(selected)
  } catch {
    return undefined
  }
}

export const makeGitSpawner = (tools: DeveloperTools | undefined, probe = runProbe) => {
  let lookup: { readonly selection: string | undefined; git?: DirectGit | undefined } | undefined

  const directGit = (installed: DeveloperTools) => {
    const selection = selectedTools(installed)

    if (lookup === undefined || lookup.selection !== selection) {
      const started: NonNullable<typeof lookup> = { selection }

      lookup = started

      void findDirectGit(installed, probe).then((git) => {
        started.git = git
      })
    }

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
