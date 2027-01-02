import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'

import type { ServerStatus } from '@harness/contracts/server-status'
import { Config, Data, Effect, Equivalence, FileSystem, Schema, Stream } from 'effect'
import type { Duration } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

import { parseLinger } from './service-availability.ts'

export class ServiceError extends Data.TaggedError('ServiceError')<{ readonly message: string }> {}

export const serviceChanged = () =>
  new ServiceError({ message: 'The service changed. Reopen Harness and try again.' })

export type Launch = {
  readonly home: string
  readonly executable: string
  readonly entry: string | undefined
  readonly path: string
  readonly database: string
  readonly port: number
}

type Program = Pick<Launch, 'executable' | 'entry'>

export const serviceProgram = (
  executable: string,
  entry: string,
  form: 'Source' | 'Native' | 'Desktop',
): Program => {
  if (form === 'Source') {
    return { executable, entry }
  }

  if (form === 'Native') {
    return { executable, entry: undefined }
  }

  const resources = dirname(executable)

  return {
    executable: join(resources, 'runtime', 'bun'),
    entry: join(resources, 'server', 'server.js'),
  }
}

const argumentsFor = ({ executable, entry }: Program) => [
  executable,
  ...(entry === undefined ? [] : ['--no-env-file', '--no-install', entry]),
  'server',
  '--quiet',
]

const decodeExecStart = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      data: Schema.Tuple([
        Schema.TupleWithRest(Schema.Tuple([Schema.NonEmptyString, Schema.Array(Schema.String)]), [
          Schema.Unknown,
        ]),
      ]),
    }),
  ),
)

const invalidProgram = () =>
  new ServiceError({ message: 'Could not verify the loaded Harness service command.' })

export const matchesLoadedProgram = Effect.fnUntraced(function* (
  platform: 'darwin' | 'linux',
  output: string | undefined,
  program: Program,
) {
  const expected = argumentsFor(program)

  if (!output) {
    return yield* invalidProgram()
  }

  if (platform === 'darwin') {
    const executable = output.match(/^\tprogram = (.+)$/mu)?.[1]
    const args = output.match(/^\targuments = \{\n((?:\t\t.*\n)+)\t\}$/mu)?.[1]

    if (!executable || !args) {
      return yield* invalidProgram()
    }

    return (
      executable === program.executable && args === expected.map((arg) => `\t\t${arg}\n`).join('')
    )
  }

  const {
    data: [[executable, args]],
  } = yield* decodeExecStart(output).pipe(Effect.mapError(invalidProgram))

  return executable === program.executable && Equivalence.Array(Equivalence.String)(args, expected)
})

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

const invoke = (
  command: string,
  args: ReadonlyArray<string>,
  absent?: number,
  forceKillAfter?: Duration.Input,
) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const child = yield* spawner.spawn(
      ChildProcess.make(command, [...args], { stdin: 'ignore', stderr: 'ignore', forceKillAfter }),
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

const userSystemctl =
  (forceKillAfter?: Duration.Input) =>
  (...args: ReadonlyArray<string>) =>
    systemctlPath === null
      ? Effect.fail(new ServiceError({ message: 'systemctl was not found in /usr/bin or /bin.' }))
      : invoke(systemctlPath, ['--user', ...args], undefined, forceKillAfter)

const systemctl = userSystemctl()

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

    const description = invoke('/bin/launchctl', ['print', target], 113)

    const inspect = description.pipe(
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
      matchesProgram: (program: Program) =>
        Effect.flatMap(description, (output) => matchesLoadedProgram('darwin', output, program)),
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
      linger: undefined,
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
    matchesProgram: (program: Program, forceKillAfter?: Duration.Input) =>
      invoke(
        '/usr/bin/busctl',
        [
          '--user',
          '--json=short',
          'get-property',
          'org.freedesktop.systemd1',
          `/org/freedesktop/systemd1/unit/harness_2d${id}_2eservice`,
          'org.freedesktop.systemd1.Service',
          'ExecStart',
        ],
        undefined,
        forceKillAfter,
      ).pipe(Effect.flatMap((output) => matchesLoadedProgram('linux', output, program))),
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
    linger: invoke(
      '/usr/bin/loginctl',
      ['show-user', String(uid), '--property=Linger', '--value'],
      undefined,
      '1 second',
    ).pipe(
      Effect.timeout('5 seconds'),
      Effect.map(parseLinger),
      Effect.orElseSucceed(() => parseLinger()),
    ),
  }
}

const provisionSystemctl = userSystemctl('1 second')

export const provisionManager = (manager: ReturnType<typeof userService>) => {
  const name = basename(manager.file)

  return {
    file: manager.file,
    render: manager.render,
    show: provisionSystemctl(
      'show',
      '--all',
      '--property=LoadState,ActiveState,MainPID,FragmentPath,UnitFileState,DropInPaths,Job,NeedDaemonReload,InvocationID',
      name,
    ),
    reload: Effect.asVoid(provisionSystemctl('daemon-reload')),
    start: Effect.asVoid(provisionSystemctl('--job-mode=fail', 'start', name)),
    matchesProgram: (program: Program) => manager.matchesProgram(program, '1 second'),
  }
}

export const registration = (database: string, purpose: 'Manage' | 'InspectUpgrade' = 'Manage') =>
  Effect.gen(function* () {
    const platform = process.platform
    const uid = process.getuid?.()

    if (
      (platform !== 'linux' && platform !== 'darwin') ||
      uid === undefined ||
      (platform === 'linux' && systemctlPath === null && purpose === 'Manage')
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

export const serviceStartup = ({ enabled }: Pick<ReturnType<typeof userService>, 'enabled'>) =>
  enabled.pipe(
    Effect.map((state): ServerStatus['startup'] => (state ? 'Enabled' : 'Disabled')),
    Effect.orElseSucceed((): ServerStatus['startup'] => 'Unknown'),
  )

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

    return { pid: current?.pid ?? 0, startup: yield* serviceStartup(manager) }
  })
