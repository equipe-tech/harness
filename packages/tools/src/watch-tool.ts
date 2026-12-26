import { compileTool, ToolFailure } from '@harness/agent-loop/tool-registry'
import type { ToolContext } from '@harness/agent-loop/tool-registry'
import type { ThreadId } from '@harness/contracts/ids'
import { CheckTarget, WatchResult, WatchTimeout } from '@harness/contracts/thread-watch'
import { Context, Effect, Schema } from 'effect'

import { backgroundNameLimit } from './background-commands.ts'

export const watchToolName = 'watch'

const Start = Schema.Struct({
  action: Schema.Literal('start'),
  name: Schema.NonEmptyString.check(
    Schema.isMaxLength(backgroundNameLimit),
    Schema.isPattern(/\S/),
  ),
  ...CheckTarget.fields,
  interval: Schema.optionalKey(CheckTarget.fields.interval),
  timeout: WatchTimeout,
})

type StartWatch = typeof Start.Type

const WatchId = Schema.Int.check(Schema.isGreaterThan(0))

const WatchInput = Schema.Union([
  Start,
  Schema.Struct({ action: Schema.Literal('list') }),
  Schema.Struct({ action: Schema.Literals(['output', 'cancel']), id: WatchId }),
])

const ActiveWatch = Schema.Struct({
  id: WatchId,
  name: Schema.String,
  command: Schema.String,
  interval: Schema.Int,
  deadline: Schema.String,
  lastExitCode: Schema.optionalKey(Schema.Int),
})

export type ActiveWatch = typeof ActiveWatch.Type

const WatchCheck = Schema.Struct({
  state: Schema.Literals(['active', ...WatchResult.literals]),
  exitCode: Schema.optionalKey(Schema.Int),
  output: Schema.String,
})

type WatchCheck = typeof WatchCheck.Type

const WatchOutput = Schema.Union([
  Schema.Struct({ ...ActiveWatch.fields, next: Schema.String }),
  Schema.Array(ActiveWatch),
  Schema.Struct({ id: WatchId, ...WatchCheck.fields }),
  Schema.Struct({ id: WatchId, cancelled: Schema.Literal(true) }),
])

export class ThreadWatches extends Context.Service<
  ThreadWatches,
  {
    readonly start: (
      request: StartWatch,
      context: ToolContext,
    ) => Effect.Effect<ActiveWatch, ToolFailure>
    readonly active: (thread: ThreadId) => ReadonlyArray<ActiveWatch>
    readonly output: (
      thread: ThreadId,
      id: number,
    ) => Effect.Effect<WatchCheck | undefined, ToolFailure>
    readonly cancel: (thread: ThreadId, id: number) => Effect.Effect<boolean, ToolFailure>
  }
>()('@harness/tools/ThreadWatches') {
  static readonly unavailable = ThreadWatches.of({
    start: () => Effect.fail(new ToolFailure({ message: 'Watches need the Harness server.' })),
    active: () => [],
    output: () => Effect.succeed(undefined),
    cancel: () => Effect.succeed(false),
  })
}

const next =
  'Finish any independent work, then end your turn. Do not poll. Harness wakes you when the watch ends, but not if it is cancelled or a later run fails or is cancelled.'

const watchTool = compileTool({
  name: watchToolName,
  description:
    'Wait for external state, such as a deploy or an endpoint, even across a Harness restart. Coordinators only. Harness runs command in the checkout every interval seconds (10-3600, default 60) until it exits 0, then wakes you. Exit 100 means that it can never succeed. Any other exit means not yet. The command must be read-only, noninteractive, and finish within 60 seconds. timeout is in seconds, up to 7 days. output returns the last check of an active or ended watch. For work that you start yourself, use background_command.',
  inputSchema: WatchInput,
  outputSchema: WatchOutput,
  lockMode: 'none',
})

const workerWatch = new ToolFailure({
  message: 'Harness does not wake a worker, so watch is not available. Wait in this turn.',
})

const unknownWatch = (id: number) => new ToolFailure({ message: `Unknown watch ID ${id}.` })

export const makeWatchTool = (watches: ThreadWatches['Service']) =>
  watchTool.bind((args, context) => {
    const { threadId } = context

    if (context.worker) {
      return workerWatch
    }

    switch (args.action) {
      case 'start':
        return Effect.map(watches.start(args, context), (watch) => ({ ...watch, next }))
      case 'list':
        return Effect.succeed(watches.active(threadId))
      case 'output':
        return Effect.flatMap(watches.output(threadId, args.id), (check) =>
          check ? Effect.succeed({ id: args.id, ...check }) : unknownWatch(args.id),
        )
      case 'cancel':
        return watches.cancel(threadId, args.id).pipe(
          Effect.filterOrFail(
            (cancelled) => cancelled,
            () => unknownWatch(args.id),
          ),
          Effect.as({ id: args.id, cancelled: true } as const),
        )
    }
  })
