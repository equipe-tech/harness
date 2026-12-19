import type { ProviderAccount } from '@harness/agent-loop/model-provider'
import type { AccountHealth, ProviderProbe } from '@harness/contracts/provider-account'
import { Clock, Effect, Fiber, Queue, Stream } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { ChildProcess } from 'effect/process'

import { accountEnvironment } from './claude-accounts.ts'
import type { ClaudeAccount, ClaudeAccounts } from './claude-accounts.ts'
import { usageArguments } from './claude-launch.ts'
import type { ClaudeLaunch, detectCli } from './claude-process.ts'
import { controlFailure, initializeUsage, usageReport } from './claude-usage.ts'
import { decodeLine, initializeLine, usageLine } from './cli-protocol.ts'

type Stage = 'cli' | 'account' | 'initialize' | 'usage' | 'process' | 'deadline'

const failed = (
  stage: Stage,
  status: AccountHealth['status'],
  version?: string,
): Effect.Effect<ProviderProbe> =>
  Effect.annotateCurrentSpan({ stage, status }).pipe(
    Effect.andThen(Clock.currentTimeMillis),
    Effect.map((checkedAt) => ({
      windows: [],
      health: { status, checkedAt, ...(version && { version }) },
    })),
  )

const query = Effect.fnUntraced(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  command: ClaudeLaunch,
  account: ClaudeAccount,
  version: string,
  signedIn: Effect.Effect<boolean, unknown>,
) {
  const input = yield* Queue.bounded<string>(2)

  const owner = yield* Effect.forkScoped(signedIn)

  const child = yield* spawner.spawn(
    ChildProcess.make(command.command, [...command.args, ...usageArguments], {
      cwd: command.cwd,
      env: accountEnvironment(command, account.directory),
      extendEnv: true,
      detached: false,
      killSignal: 'SIGKILL',
      stdin: Stream.fromQueue(input).pipe(Stream.encodeText),
      stderr: 'ignore',
    }),
  )

  let remaining = 1024 * 1024

  const output = yield* child.stdout.pipe(
    Stream.takeWhile((chunk) => {
      remaining -= chunk.byteLength

      return remaining >= 0
    }),
    Stream.decodeText(),
    Stream.splitLines,
    Stream.filter((line) => line.trim() !== ''),
    Stream.toQueue({ capacity: 8 }),
  )

  const request = Effect.fnUntraced(function* (line: (id: string) => string) {
    const id = crypto.randomUUID()

    yield* Queue.offer(input, line(id))

    while (true) {
      const message = yield* decodeLine(yield* Queue.take(output), 0n)

      if (message.type === 'control_response' && message.response.request_id === id) {
        return message.response
      }
    }
  })

  const start = yield* request(initializeLine)

  if (start.subtype !== 'success') {
    return yield* failed('initialize', controlFailure(start.error), version)
  }

  const initialized = initializeUsage(start.response, account)

  if (initialized.status !== 'Ready') {
    return yield* failed('initialize', initialized.status, version)
  }

  if (!initialized.verified && !(yield* Fiber.join(owner))) {
    return yield* failed('initialize', 'SignedOut', version)
  }

  const usage = yield* request(usageLine)

  if (usage.subtype !== 'success') {
    return yield* failed('usage', controlFailure(usage.error), version)
  }

  const report = usageReport(usage.response, initialized, version, yield* Clock.currentTimeMillis)

  yield* Effect.annotateCurrentSpan({
    stage: 'usage',
    status: report.health.status,
    windows: report.windows.length,
  })

  return report
}, Effect.scoped)

const attributed = ({ health }: ProviderProbe) =>
  health.models !== undefined || health.status === 'RateLimited'

const selectAccount = (
  accounts: ClaudeAccounts,
  id: string,
): Effect.Effect<ClaudeAccount | 'Unavailable' | 'SignedOut'> =>
  accounts.inspect.pipe(
    Effect.map(
      ({ accounts: listed, incomplete }) =>
        listed.find((account) => account.id === id) ?? (incomplete ? 'Unavailable' : 'SignedOut'),
    ),
    Effect.orElseSucceed(() => 'Unavailable' as const),
  )

const confirmOwner = Effect.fnUntraced(function* (
  signedIn: Effect.Effect<boolean, unknown>,
  report: ProviderProbe,
  version: string,
) {
  if (!attributed(report)) {
    return report
  }

  const current = yield* Effect.result(signedIn)

  if (current._tag === 'Success' && current.success) {
    return report
  }

  return yield* failed('account', current._tag === 'Success' ? 'SignedOut' : 'Unavailable', version)
})

export const makeUsageProbe = (
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  command: ClaudeLaunch,
  accounts: ClaudeAccounts,
  cli: ReturnType<typeof detectCli>,
) => {
  const probe = Effect.fnUntraced(
    function* (selection: ReturnType<typeof selectAccount>) {
      const detected = yield* Effect.result(cli)

      if (detected._tag === 'Failure') {
        return yield* failed('cli', 'Unavailable')
      }

      const { compatible, version } = detected.success

      if (!compatible || !version) {
        return yield* failed('cli', 'Incompatible', version)
      }

      const account = yield* selection

      if (typeof account === 'string') {
        return yield* failed('account', account, version)
      }

      const signedIn = accounts.signedInAs(account)

      const report = yield* query(spawner, command, account, version, signedIn).pipe(
        Effect.catch(() => failed('process', 'Unavailable', version)),
      )

      return yield* confirmOwner(signedIn, report, version)
    },
    (effect) =>
      effect.pipe(
        Effect.timeout('15 seconds'),
        Effect.catch(() => failed('deadline', 'Unavailable')),
        Effect.withSpan('ClaudeUsage.probe'),
      ),
  )

  return {
    discovered: (account: ClaudeAccount) => probe(Effect.succeed(account)),
    requested: (account: ProviderAccount) =>
      account.provider === 'Claude'
        ? probe(selectAccount(accounts, account.id))
        : failed('account', 'Unsupported'),
  }
}
