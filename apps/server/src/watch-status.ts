import { savedWaits } from '@harness/agent-loop/background-waits'
import type { PendingWatch } from '@harness/agent-loop/background-waits'
import { threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolFailure } from '@harness/agent-loop/tool-registry'
import type { CommandLog, CommandSummary } from '@harness/contracts/background-command'
import type { ThreadId } from '@harness/contracts/ids'
import type { PullRequestReading, WatchReport } from '@harness/contracts/thread-watch'
import type { ActiveWatch } from '@harness/tools/watch-tool'
import { Effect, Struct } from 'effect'
import { SqlClient } from 'effect/sql'

import { checkLog } from './check-watch.ts'
import type { CheckOutcome, LastCheck } from './check-watch.ts'
import { readingLog, readingOf } from './pull-request-wait.ts'

export type Active = PendingWatch & {
  readonly last?: LastCheck
  readonly reading?: PullRequestReading
}

export const activeWatch = ({ id, name, watch, last, reading }: Active): ActiveWatch => {
  const { target } = watch
  const deadline = new Date(watch.deadline).toISOString()

  if (target.kind === 'room') {
    return { id, name, deadline, room: { until: target.until } }
  }

  return target.kind === 'check'
    ? {
        id,
        name,
        command: target.command,
        interval: target.interval,
        deadline,
        ...(last?.exitCode !== undefined && { lastExitCode: last.exitCode }),
      }
    : {
        id,
        name,
        deadline,
        pullRequest: Struct.omit(reading ?? readingOf(target), ['failedChecks']),
        ...(target.until === 'merged' && {
          blockers: target.known.blockers.map(({ kind }) => kind),
        }),
      }
}

export const summary = ({ id, name, watch }: Active): CommandSummary => ({
  id,
  name,
  completion: 'resume',
  status: 'running',
  startedAt: watch.startedAt,
  watch: true,
  ...(watch.target.kind === 'pullRequest' && {
    pullRequest: Struct.pick(watch.target, ['owner', 'name', 'number']),
  }),
})

const listening = (until: 'post' | 'mention') =>
  until === 'post' ? 'Listening for a post.' : 'Listening for a mention.'

export const watchLog = ({ watch: { target }, last, reading }: Active): CommandLog =>
  target.kind === 'room'
    ? { output: listening(target.until), truncated: false }
    : target.kind === 'check'
      ? { command: target.command, output: last ? checkLog(last) : '', truncated: false }
      : { output: readingLog(reading ?? readingOf(target)), truncated: false }

const checkOutcome = ({
  exitCode,
  output,
  pullRequest,
  room,
}: Partial<CheckOutcome> & Pick<WatchReport, 'pullRequest' | 'room'> = {}) => ({
  ...(room ? { room } : pullRequest ? { pullRequest } : { output: output ?? '' }),
  ...(exitCode !== undefined && { exitCode }),
})

export const activeOutcome = ({ watch: { target }, last, reading }: Active) =>
  target.kind === 'room'
    ? { output: listening(target.until) }
    : target.kind === 'check'
      ? checkOutcome(last)
      : { pullRequest: reading ?? readingOf(target) }

export const endedWatch = (database: string, thread: ThreadId, id: number) =>
  Effect.gen(function* () {
    const rows = yield* savedWaits(yield* SqlClient.SqlClient).read(thread)
    const saved = rows.find((row) => row.id === id)?.watch?.outcome

    if (saved) {
      return { state: saved.result, ...checkOutcome(saved) }
    }

    const events = yield* ThreadStore.use((store) => store.read(thread))

    const report = events
      .flatMap((event) => (event._tag === 'InputQueued' ? (event.background ?? []) : []))
      .find((entry) => entry.id === id)

    return report?.watch
      ? { state: report.watch.result, ...checkOutcome({ ...report, ...report.watch }) }
      : undefined
  }).pipe(
    Effect.provide([ThreadStore.sqlite(database), threadDatabaseReader(database)]),
    Effect.mapError(() => new ToolFailure({ message: 'Could not read the watch.' })),
  )
