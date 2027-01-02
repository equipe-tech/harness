import { CommandSummary } from '@harness/contracts/background-command'
import type {
  BackgroundCommand,
  DeleteBackgroundCommand,
  RunningCommands,
} from '@harness/contracts/background-command'
import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { CommandSessions } from '@harness/tools/command-sessions'
import { Clock, Effect, Stream, Struct } from 'effect'

import { makeInbox, pace } from './thread-changes.ts'
import type { WatchList } from './thread-watches.ts'
import { unavailable } from './workspace-unavailable.ts'

type Commands = CommandSessions['Service']['background']

type CommandSource = Pick<Commands, 'list' | 'detail' | 'subscribe'>

const subscribeWatches = (
  watches: WatchList | undefined,
  { threadId, commandId }: { readonly threadId: ThreadId; readonly commandId: number | undefined },
  changed: () => void,
) =>
  watches?.subscribe((thread, id) => {
    if (thread === threadId && (commandId === undefined || commandId === id)) {
      changed()
    }
  })

const summaryFields = Struct.keys(Struct.omit(CommandSummary.fields, ['pullRequest']))

export const commandSummary = (command: BackgroundCommand): CommandSummary =>
  Struct.pick(command, summaryFields)

const watch = <A>(
  {
    commands,
    watches,
  }: { readonly commands: CommandSource; readonly watches?: WatchList | undefined },
  threads: ReadonlyArray<ThreadId>,
  target: number | undefined,
  read: () => A | undefined,
) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const inbox = yield* makeInbox
      const budget = pace(yield* Clock.Clock, 150_000_000n)

      const take = inbox.takeAfter((pending) =>
        pending.has('Interactive') ? 0n : budget.remaining(),
      )

      const subscriptions = threads.flatMap((threadId) => [
        commands.subscribe(
          (_, __, command) => inbox.wake(command?.status === 'running' ? 'Text' : 'Interactive'),
          { threadId, commandId: target },
        ),
        subscribeWatches(watches, { threadId, commandId: target }, () => inbox.wake('Interactive')),
      ])

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const unsubscribe of subscriptions) {
            unsubscribe?.()
          }
        }),
      )

      inbox.wake('Interactive')

      return Stream.fromEffectRepeat(
        Effect.gen(function* () {
          yield* take

          budget.mark()

          return read() ?? (yield* new WorkspaceError({ reason: 'NotFound' }))
        }),
      ).pipe(Stream.changes)
    }),
  )

export const backgroundWatch = (commands: CommandSource | undefined, watches?: WatchList) => ({
  WatchBackgroundCommands: ({
    id,
  }: {
    readonly id: ThreadId
  }): Stream.Stream<ReadonlyArray<CommandSummary>, WorkspaceError> =>
    commands
      ? watch({ commands, watches }, [id], undefined, () => [
          ...commands.list(id, 'Web').map(commandSummary),
          ...(watches?.list(id) ?? []),
        ])
      : Stream.make([]),
  WatchRunningCommands: ({
    threads,
  }: {
    readonly threads: ReadonlyArray<ThreadId>
  }): Stream.Stream<RunningCommands, WorkspaceError> =>
    commands
      ? watch({ commands }, threads, undefined, () =>
          threads.flatMap((thread) => {
            const running = commands
              .list(thread, 'Web')
              .filter(({ finishedAt }) => finishedAt === undefined).length

            return running > 0 ? [{ thread, running }] : []
          }),
        )
      : Stream.make([]),
  WatchBackgroundLog: ({ id, commandId }: { readonly id: ThreadId; readonly commandId: number }) =>
    commands
      ? watch(
          { commands, watches },
          [id],
          commandId,
          () => commands.detail(id, commandId) ?? watches?.log(id, commandId),
        )
      : Stream.fail(new WorkspaceError({ reason: 'ReadOnly' })),
})

export const deleteBackgroundCommand = (
  commands: Commands | undefined,
  { id, commandId, startedAt }: typeof DeleteBackgroundCommand.payloadSchema.Type,
  watches?: WatchList,
) =>
  Effect.gen(function* () {
    if (!commands) {
      return yield* new WorkspaceError({ reason: 'ReadOnly' })
    }

    if (commands.dismiss(id, commandId, startedAt)) {
      return
    }

    const cancelled = yield* (
      watches?.cancel(id, commandId, startedAt) ?? Effect.succeed(false)
    ).pipe(Effect.mapError(unavailable))

    if (!cancelled) {
      return yield* new WorkspaceError({ reason: 'NotFound' })
    }
  })
