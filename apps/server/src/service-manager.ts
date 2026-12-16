import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

import type { ServerStatus } from '@harness/contracts/server-status'
import { Config, Data, Effect, FileSystem, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

export class ServiceError extends Data.TaggedError('ServiceError')<{ readonly message: string }> {}

type Launch = {
  readonly home: string
  readonly executable: string
  readonly entry: string
  readonly path: string
  readonly database: string
  readonly port: number
}

type Program = Pick<Launch, 'executable' | 'entry'>

const argumentsFor = ({ executable, entry }: Program) => [
  executable,
  '--no-env-file',
  '--no-install',
  entry,
  'server',
  '--quiet',
]

const environment = ({ home, path, database, port }: Launch) => ({
  HOME: home,
  PATH: path,
  HARNESS_DATABASE: database,
  HARNESS_PORT: String(port),
})

const plistString = (value: string) => `<string>${Bun.escapeHTML(value)}</string>`

const launchArguments = (program: Program) =>
  `<array>${argumentsFor(program).map(plistString).join('')}</array>`

const launchAgent = (label: string, launch: Launch) => `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
<key>Label</key>${plistString(label)}
<key>ProgramArguments</key>
${launchArguments(launch)}
<key>EnvironmentVariables</key>
<dict>${Object.entries(environment(launch))
  .map(([key, value]) => `<key>${key}</key>${plistString(value)}`)
  .join('')}</dict>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>RunAtLoad</key><true/>
</dict>
</plist>
`

const unitString = (value: string) => JSON.stringify(value.replaceAll('%', '%%'))

const execStart = (program: Program) =>
  `ExecStart=:${argumentsFor(program).map(unitString).join(' ')}`

const systemdUnit = (launch: Launch) => `[Unit]
Description=Harness local server

[Service]
Type=exec
${execStart(launch)}
${Object.entries(environment(launch))
  .map(([key, value]) => `Environment=${unitString(`${key}=${value}`)}`)
  .join('\n')}
Restart=on-failure
RestartSec=5s

[Install]
WantedBy=default.target
`

const invoke = (command: string, args: ReadonlyArray<string>, absent?: number) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const child = yield* spawner.spawn(
      ChildProcess.make(command, [...args], { stdin: 'ignore', stderr: 'ignore' }),
    )

    const output = yield* Stream.mkString(child.stdout.pipe(Stream.decodeText()))
    const code = yield* child.exitCode

    if (code === absent) {
      return undefined
    }

    if (code !== 0) {
      return yield* new ServiceError({
        message: `${command} ${args.join(' ')} failed (exit ${code}). Check your user session.`,
      })
    }

    return output
  }).pipe(
    Effect.scoped,
    Effect.timeout('30 seconds'),
    Effect.mapError((error) =>
      error._tag === 'ServiceError'
        ? error
        : new ServiceError({ message: `Could not run ${command}. Check your user session.` }),
    ),
  )

const systemctlPath = Bun.which('systemctl', { PATH: '/usr/bin:/bin' })

const systemctl = (...args: ReadonlyArray<string>) =>
  systemctlPath === null
    ? Effect.fail(new ServiceError({ message: 'systemctl was not found in /usr/bin or /bin.' }))
    : invoke(systemctlPath, ['--user', ...args])

const removeFile = (file: string) => Effect.flatMap(FileSystem.FileSystem, (fs) => fs.remove(file))

export const userService = (
  platform: 'darwin' | 'linux',
  home: string,
  uid: number,
  database: string,
  configHome: string,
) => {
  const id = new Bun.CryptoHasher('sha256').update(database).digest('hex')

  if (platform === 'darwin') {
    const label = `com.equipetech.harness.${id}`
    const file = join(home, 'Library', 'LaunchAgents', `${label}.plist`)
    const domain = `gui/${uid}`
    const target = `${domain}/${label}`

    const bootout = Effect.asVoid(invoke('/bin/launchctl', ['bootout', '--wait', target]))

    const inspect = invoke('/bin/launchctl', ['print', target], 113).pipe(
      Effect.map((output) => ({
        loaded: output !== undefined,
        pid: Number(output?.match(/^\s*pid = (\d+)$/mu)?.[1] ?? 0),
      })),
    )

    return {
      file,
      home,
      render: (launch: Launch) => launchAgent(label, launch),
      program: launchArguments,
      inspect,
      ready: Effect.asVoid(invoke('/bin/launchctl', ['print-disabled', domain])),
      enable: Effect.void,
      enabled: invoke('/bin/launchctl', ['print-disabled', domain]).pipe(
        Effect.map(
          (output) =>
            !output
              ?.split('\n')
              .some((line) => line.includes(`"${label}"`) && line.includes('disabled')),
        ),
      ),
      resume: Effect.asVoid(invoke('/bin/launchctl', ['kickstart', target])),
      unload: bootout,
      stop: bootout,
      start: Effect.asVoid(invoke('/bin/launchctl', ['bootstrap', domain, file])),
      remove: removeFile(file),
    }
  }

  const name = `harness-${id}.service`
  const reload = systemctl('daemon-reload')
  const file = join(configHome, 'systemd', 'user', name)

  return {
    file,
    home,
    render: systemdUnit,
    program: execStart,
    ready: Effect.asVoid(systemctl('show', '--property=Version', '--value')),
    enable: Effect.asVoid(systemctl('enable', name)),
    enabled: systemctl('show', '--property=UnitFileState', '--value', name).pipe(
      Effect.map((state) => state?.trim() === 'enabled'),
    ),
    inspect: systemctl('show', '--property=MainPID', '--value', name).pipe(
      Effect.map((output) => ({ loaded: true, pid: Number(output?.trim()) })),
    ),
    resume: Effect.asVoid(systemctl('start', name)),
    unload: Effect.void,
    stop: Effect.asVoid(systemctl('stop', name)),
    start: Effect.gen(function* () {
      yield* reload

      yield* systemctl('start', name)
    }),
    remove: Effect.gen(function* () {
      yield* systemctl('disable', name)

      yield* removeFile(file)

      yield* reload
    }),
  }
}

export const registration = (database: string) =>
  Effect.gen(function* () {
    const platform = process.platform
    const uid = process.getuid?.()

    if (
      (platform !== 'linux' && platform !== 'darwin') ||
      uid === undefined ||
      (platform === 'linux' && systemctlPath === null)
    ) {
      return yield* new ServiceError({
        message: 'User services require macOS or Linux with systemd.',
      })
    }

    const home = homedir()
    const config = yield* Config.String('XDG_CONFIG_HOME').pipe(Config.withDefault(''))
    const configHome = isAbsolute(config) ? config : join(home, '.config')

    return userService(platform, home, uid, database, configHome)
  })

export const serviceStatus = (database: string) =>
  Effect.gen(function* (): Effect.fn.Return<
    Pick<ServerStatus, 'pid' | 'startup'>,
    never,
    FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner
  > {
    const manager = yield* registration(database).pipe(Effect.orElseSucceed(() => undefined))

    if (!manager) {
      return { pid: 0, startup: 'Unsupported' }
    }

    const fs = yield* FileSystem.FileSystem
    const exists = yield* fs.exists(manager.file).pipe(Effect.orElseSucceed(() => undefined))

    if (!exists) {
      const reachable = exists === false && (yield* Effect.isSuccess(manager.ready))

      return { pid: 0, startup: reachable ? 'Disabled' : 'Unknown' }
    }

    const current = yield* manager.inspect.pipe(Effect.orElseSucceed(() => undefined))
    const enabled = yield* manager.enabled.pipe(Effect.orElseSucceed(() => undefined))

    return {
      pid: current?.pid ?? 0,
      startup: enabled === undefined ? 'Unknown' : enabled ? 'Enabled' : 'Disabled',
    }
  })
