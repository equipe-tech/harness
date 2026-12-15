import type { ProviderAccount } from '@harness/agent-loop/model-provider'
import type { AccountHealth, ProviderProbe } from '@harness/contracts/provider-account'
import { Clock, Effect, Queue, Stream } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { ChildProcess } from 'effect/process'

import { accountEnvironment } from './claude-accounts.ts'
import type { ClaudeAccount, makeClaudeAccounts } from './claude-accounts.ts'
import { usageArguments } from './claude-launch.ts'
import { detectCli } from './claude-process.ts'
import type { ClaudeLaunch } from './claude-process.ts'
import { controlFailure, initializeUsage, usageReport } from './claude-usage.ts'
import { decodeLine, initializeLine, usageLine } from './cli-protocol.ts'

const failed = (status: AccountHealth['status'], version?: string): Effect.Effect<ProviderProbe> =>
  Effect.map(Clock.currentTimeMillis, (checkedAt) => ({
    windows: [],
    health: { status, checkedAt, ...(version && { version }) },
  }))

const query = Effect.fnUntraced(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  command: ClaudeLaunch,
  account: ClaudeAccount,
  version: string,
) {
  const input = yield* Queue.bounded<string>(2)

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
    return yield* failed(controlFailure(start.error), version)
  }

  const initialized = initializeUsage(start.response, account)

  if (initialized.status !== 'Ready') {
    return yield* failed(initialized.status, version)
  }

  const usage = yield* request(usageLine)

  return usage.subtype === 'success'
    ? usageReport(usage.response, initialized, version, yield* Clock.currentTimeMillis)
    : yield* failed(controlFailure(usage.error), version)
}, Effect.scoped)

export const makeUsageProbe = (
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  command: ClaudeLaunch,
  accounts: Effect.Success<ReturnType<typeof makeClaudeAccounts>>,
) =>
  Effect.fnUntraced(
    function* (requested: ProviderAccount) {
      if (requested.provider !== 'Claude') {
        return yield* failed('Unsupported')
      }

      const { compatible, version } = yield* detectCli(spawner, command)

      if (!compatible || !version) {
        return yield* failed('Incompatible', version)
      }

      const { accounts: listed, incomplete } = yield* accounts.inspect
      const account = listed.find(({ id }) => id === requested.id)

      if (!account) {
        return yield* failed(incomplete ? 'Unavailable' : 'SignedOut', version)
      }

      if (!(yield* accounts.signedInAs(account))) {
        return yield* failed('SignedOut', version)
      }

      const report = yield* query(spawner, command, account, version).pipe(
        Effect.catch(() => failed('Unavailable', version)),
      )

      return (yield* accounts.signedInAs(account)) ? report : yield* failed('SignedOut', version)
    },
    (effect) =>
      effect.pipe(
        Effect.timeout('15 seconds'),
        Effect.catch(() => failed('Unavailable')),
      ),
  )
