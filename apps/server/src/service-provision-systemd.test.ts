import { expect, test } from 'bun:test'
import { basename } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { Effect, Option, Scope, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

import { readServerState } from './local-connection.ts'
import { provisionManager } from './service-manager.ts'
import { fixture } from './service-provision.fixture.ts'

const systemctl = Bun.which('systemctl', { PATH: '/usr/bin:/bin' })

const absent = `MainPID=0
LoadState=not-found
ActiveState=inactive
FragmentPath=
DropInPaths=
UnitFileState=
Job=
NeedDaemonReload=no
InvocationID=
`

const server = `#!/bin/sh
set -eu
umask 077
printf '{"pid":%s,"url":"http://127.0.0.1:9411","socket":"%s/server.sock"}' "$$" "$HOME" > "$HARNESS_DATABASE.server.json"
echo ready
exec /bin/cat`

const runnerObservation = Effect.fnUntraced(function* (
  adapter: ReturnType<typeof provisionManager>,
) {
  expect(process.env.RUNNER_ENVIRONMENT).toBe('github-hosted')

  const properties = yield* adapter.show

  expect(properties?.split('\n')).toContain('LoadState=not-found')

  return Effect.succeed(properties)
})

const freshUnit = Effect.fnUntraced(function* (source: 'Fixture' | 'Runner') {
  const { fs, service, state, provision, database, status, file, wants, executable, home } =
    yield* fixture

  const name = basename(file)
  const adapter = provisionManager(service)
  const initial = source === 'Runner' ? yield* runnerObservation(adapter) : adapter.show
  const scope = yield* Effect.scope
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const output = (body: string) => spawner.spawn(ChildProcess.make('/usr/bin/printf', ['%s', body]))

  yield* fs.writeFileString(executable, server)

  const start = Effect.gen(function* () {
    const child = yield* spawner
      .spawn(
        ChildProcess.make(executable, ['server', '--quiet'], {
          env: { HOME: home, HARNESS_DATABASE: database },
          stdin: 'pipe',
        }),
      )
      .pipe(Scope.provide(scope))

    const line = yield* child.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead)

    expect(Option.getOrUndefined(line)).toBe('ready')

    state.pid = child.pid

    return yield* output('')
  })

  const commands = ChildProcessSpawner.make((command) => {
    if (command._tag !== 'StandardCommand') {
      return Effect.die('Unexpected pipe')
    }

    if (command.command === '/usr/bin/busctl') {
      expect(command.args.at(-1)).toBe('ExecStart')

      return output(
        JSON.stringify({ data: [[executable, [executable, 'server', '--quiet'], false]] }),
      )
    }

    expect(command.command).toEqual(systemctl ?? '')
    expect(command.args[0]).toBe('--user')

    if (command.args[1] === 'daemon-reload') {
      return Effect.gen(function* () {
        state.loaded = yield* fs.exists(file)

        return yield* output('')
      })
    }

    if (command.args[1] === '--job-mode=fail') {
      expect(command.args).toEqual(['--user', '--job-mode=fail', 'start', name])

      return start
    }

    expect(command.args).toEqual([
      '--user',
      'show',
      '--all',
      '--property=LoadState,ActiveState,MainPID,FragmentPath,UnitFileState,DropInPaths,Job,NeedDaemonReload,InvocationID',
      name,
    ])

    return output(state.loaded ? status() + '\n' : absent)
  })

  yield* provision({
    ...adapter,
    show: Effect.suspend(() => (state.loaded ? adapter.show : initial)),
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, commands))

  const published = Option.getOrThrow(yield* readServerState(database))

  expect(yield* fs.readLink(wants)).toBe(file)
  expect(status()).toContain('UnitFileState=enabled')
  expect(status()).toContain('ActiveState=active')
  expect(state.pid).toBeGreaterThan(0)
  expect(published.pid).toBe(state.pid)
})

const check = (source: 'Fixture' | 'Runner') =>
  freshUnit(source).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

test.skipIf(process.platform !== 'linux' || !systemctl)(
  'the provisioning adapter accepts the absent unit fixture and verifies the started PID',
  () => check('Fixture'),
)

test.skipIf(process.platform !== 'linux' || process.env.GITHUB_ACTIONS !== 'true')(
  'provisioning accepts the real systemd user manager response for a missing unit on the hosted runner',
  () => check('Runner'),
)
