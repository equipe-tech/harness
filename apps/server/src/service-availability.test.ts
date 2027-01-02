import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import type { ServerStatus } from '@harness/contracts/server-status'
import { Effect, Fiber } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { TestClock } from 'effect/testing'

import { run } from './scenario.test-utils.ts'
import { ServerStatusReader } from './server-status.ts'
import { serviceAvailability } from './service-availability.ts'
import { manageService } from './service-lifecycle.ts'
import { userService } from './service-manager.ts'
import { fixture } from './service-provision.fixture.ts'
import { ThreadExecution } from './thread-execution.ts'

test.each([
  ['Service', 'Enabled', 'Enabled', 'KeepsRunning', 'Starts', 0],
  ['Service', 'Enabled', 'Disabled', 'Stops', 'WaitsForLogin', 1],
  ['Service', 'Enabled', 'Unknown', 'Unknown', 'Unknown', 1],
  ['Service', 'Disabled', 'Enabled', 'KeepsRunning', 'DoesNotStart', 1],
  ['Service', 'Unknown', 'Enabled', 'KeepsRunning', 'Unknown', 1],
  ['Foreground', 'Enabled', 'Enabled', 'Unknown', 'Starts', 1],
  ['Foreground', 'Disabled', 'Disabled', 'Unknown', 'DoesNotStart', 2],
  ['Foreground', 'Unsupported', 'Disabled', 'Unknown', 'Unknown', 1],
] as const)(
  '%s, startup %s and lingering %s: after logout %s, after a reboot %s',
  (mode, startup, linger, afterLogout, afterReboot, actions) => {
    const result = serviceAvailability({ mode, startup }, linger)

    expect(result.expected).toEqual({ afterLogout, afterReboot })
    expect(result.actions).toHaveLength(actions)
  },
)

const reader = (
  mode: 'Desktop' | 'Foreground',
  manager: Effect.Effect<Pick<ServerStatus, 'pid' | 'startup'>>,
) => ServerStatusReader.layer(mode, manager, () => undefined)

const reported = (mode: 'Desktop' | 'Foreground', manager: Parameters<typeof reader>[1]) =>
  Effect.flatMap(ServerStatusReader, (status) => status.read(9411)).pipe(
    Effect.provide(reader(mode, manager)),
    Effect.updateService(ThreadExecution, (execution) => ({
      ...execution,
      activeRuns: Effect.succeed(3),
    })),
    Effect.provide(ThreadExecution.readOnly),
  )

const intrusive = /\bstop it\b|service install/iu

test('a server with active runs and a stalled manager is neither disowned nor told to stop', () =>
  run(
    Effect.gen(function* () {
      const read = yield* reported('Foreground', Effect.never).pipe(
        Effect.forkChild({ startImmediately: true }),
      )

      yield* TestClock.adjust('1 second')

      const status = yield* Fiber.join(read)
      const { expected, actions } = serviceAvailability(status, 'Enabled')

      expect(status).toMatchObject({ mode: 'Foreground', startup: 'Unknown', activeRuns: 3 })
      expect(expected).toEqual({ afterLogout: 'Unknown', afterReboot: 'Unknown' })
      expect(actions).toEqual([expect.stringContaining('Could not confirm')])
      expect(actions.join(' ')).not.toMatch(intrusive)
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test.each([
  ['Foreground', 0, 'Enabled'],
  ['Foreground', 0, 'Disabled'],
  ['Desktop', 0, 'Unknown'],
  ['Foreground', 0, 'Unsupported'],
] as const)(
  'a %s server whose manager reports PID %i and %s is not told to stop or install',
  (mode, pid, startup) =>
    run(
      Effect.gen(function* () {
        const status = yield* reported(mode, Effect.succeed({ pid, startup }))
        const { expected, actions } = serviceAvailability(status, 'Enabled')

        expect(expected.afterLogout).toBe('Unknown')
        expect(actions).toHaveLength(1)
        expect(actions.join(' ')).not.toMatch(intrusive)
      }),
    ),
)

test('only a confirmed service that is disabled is told to install for startup', () =>
  run(
    Effect.gen(function* () {
      const status = yield* reported(
        'Foreground',
        Effect.succeed({ pid: process.pid, startup: 'Disabled' }),
      )

      expect(status.mode).toBe('Service')

      expect(serviceAvailability(status, 'Enabled')).toEqual({
        expected: { afterLogout: 'KeepsRunning', afterReboot: 'DoesNotStart' },
        actions: [expect.stringContaining('harness service install')],
      })
    }),
  ))

const loginctl =
  (script: string) => (spawner: ChildProcessSpawner.ChildProcessSpawner['Service']) =>
    ChildProcessSpawner.make((command) => {
      if (command._tag !== 'StandardCommand' || command.command !== '/usr/bin/loginctl') {
        return Effect.die('Unexpected command')
      }

      expect(command.args).toEqual(['show-user', '1000', '--property=Linger', '--value'])

      return spawner.spawn(ChildProcess.make('/bin/sh', ['-c', script]))
    })

const status = (script: string, platform: 'darwin' | 'linux' = 'linux', enabled = true) =>
  Effect.gen(function* () {
    const { fs, database, home, service, publish } = yield* fixture
    const agent = userService('darwin', home, 1000, database, home)

    const manager = {
      ...(platform === 'linux' ? service : agent),
      file: service.file,
      inspect: Effect.succeed({ loaded: true, pid: process.pid }),
      enabled: Effect.succeed(enabled),
    }

    yield* fs.makeDirectory(`${home}/.config/systemd/user`, { recursive: true })

    yield* fs.writeFileString(service.file, 'unit', { mode: 0o600 })

    yield* publish

    const text = yield* manageService('status', database, manager).pipe(
      Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, loginctl(script)),
    )

    return text.split('\n').slice(2)
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer))

test.each([
  [
    'echo yes',
    'Expected after logout: keeps running',
    'Expected after a reboot: starts without a login',
    2,
  ],
  [
    'echo no',
    'Expected after logout: stops with the last session',
    'Expected after a reboot: starts at the next login',
    3,
  ],
  [
    'echo yes; exit 1',
    'Expected after logout: not verified',
    'Expected after a reboot: not verified',
    3,
  ],
  ['echo maybe', 'Expected after logout: not verified', 'Expected after a reboot: not verified', 3],
] as const)(
  'a running and enabled systemd service reports what logind answers to %p',
  (script, afterLogout, afterReboot, lines) =>
    run(
      Effect.gen(function* () {
        const report = yield* status(script)

        expect(report.slice(0, 2)).toEqual([afterLogout, afterReboot])
        expect(report).toHaveLength(lines)
      }),
    ),
)

test('a lingering user does not make a disabled service start after a reboot', () =>
  run(
    Effect.gen(function* () {
      expect((yield* status('echo yes', 'linux', false)).slice(0, 2)).toEqual([
        'Expected after logout: keeps running',
        'Expected after a reboot: does not start',
      ])
    }),
  ))

test('the macOS status does not ask logind', () =>
  run(Effect.map(status('exit 1', 'darwin'), (report) => expect(report).toEqual([]))))
