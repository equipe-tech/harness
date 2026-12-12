import { CommandSummary } from '@harness/contracts/background-command'
import type {
  BackgroundCommand,
  DeleteBackgroundCommand,
} from '@harness/contracts/background-command'
import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { CommandSessions } from '@harness/tools/command-sessions'
import { Clock, Effect, Stream, Struct } from 'effect'

import { makeInbox, pace } from './thread-changes.ts'

type Commands = CommandSessions['Service']['background']

type CommandSource = Pick<Commands, 'list' | 'log' | 'subscribe'>

const summaryFields = Struct.keys(CommandSummary.fields)

export const commandSummary = (command: BackgroundCommand): CommandSummary =>
  Struct.pick(command, summaryFields)

const watch = <A>(
  commands: CommandSource,
  id: ThreadId,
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

      const unsubscribe = commands.subscribe((thread, key, command) => {
        if (thread === id && (target === undefined || key === target)) {
          inbox.wake(command?.status === 'running' ? 'Text' : 'Interactive')
        }
      }, 'Web')

      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe))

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

export const backgroundWatch = (commands: CommandSource | undefined) => ({
  WatchBackgroundCommands: ({
    id,
  }: {
    readonly id: ThreadId
  }): Stream.Stream<ReadonlyArray<CommandSummary>, WorkspaceError> =>
    commands
      ? watch(commands, id, undefined, () => commands.list(id, 'Web').map(commandSummary))
      : Stream.make([]),
  WatchBackgroundLog: ({ id, commandId }: { readonly id: ThreadId; readonly commandId: number }) =>
    commands
      ? watch(commands, id, commandId, () => commands.log(id, commandId))
      : Stream.fail(new WorkspaceError({ reason: 'ReadOnly' })),
})

export const deleteBackgroundCommand = (
  commands: Commands | undefined,
  { id, commandId, startedAt }: typeof DeleteBackgroundCommand.payloadSchema.Type,
) =>
  Effect.gen(function* () {
    if (!commands) {
      return yield* new WorkspaceError({ reason: 'ReadOnly' })
    }

    if (!commands.dismiss(id, commandId, startedAt)) {
      return yield* new WorkspaceError({ reason: 'NotFound' })
    }
  })

export const stopBackgroundCommands = (
  commands: Commands | undefined,
  id: ThreadId,
  targets: ReadonlyArray<number>,
) =>
  Effect.gen(function* () {
    if (!commands) {
      return yield* new WorkspaceError({ reason: 'ReadOnly' })
    }

    const available = new Set(commands.list(id).map((command) => command.id))

    if (targets.some((key) => !available.has(key))) {
      return yield* new WorkspaceError({ reason: 'NotFound' })
    }

    for (const key of targets) {
      commands.stop(id, key)
    }
  })
