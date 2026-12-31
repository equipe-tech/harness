import { compileTool, ToolFailure } from '@harness/agent-loop/tool-registry'
import type { ToolContext } from '@harness/agent-loop/tool-registry'
import type { ThreadId } from '@harness/contracts/ids'
import { PullRequestStatus, PullRequestTarget } from '@harness/contracts/pull-request'
import {
  CheckTarget,
  PullRequestCondition,
  PullRequestReading,
  PullRequestReport,
  RoomCondition,
  WatchReport,
  WatchResult,
  WatchTimeout,
} from '@harness/contracts/thread-watch'
import { Context, Effect, Schema, Struct } from 'effect'

import { backgroundNameLimit } from './background-commands.ts'

export const watchToolName = 'watch'

const StartCheck = Schema.Struct({
  action: Schema.Literal('start'),
  name: Schema.NonEmptyString.check(
    Schema.isMaxLength(backgroundNameLimit),
    Schema.isPattern(/\S/),
  ),
  ...CheckTarget.fields,
  interval: Schema.optionalKey(CheckTarget.fields.interval),
  timeout: WatchTimeout,
})

const StartPullRequest = Schema.Struct({
  action: Schema.Literal('start'),
  kind: Schema.Literal('pullRequest'),
  until: PullRequestCondition,
  number: Schema.optionalKey(
    PullRequestTarget.fields.number.check(Schema.isLessThanOrEqualTo(2 ** 31 - 1)),
  ),
  repository: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(200), Schema.isPattern(/^[^/\s]+\/[^/\s]+$/u)),
  ),
  timeout: WatchTimeout,
})

const StartRoom = Schema.Struct({
  action: Schema.Literal('start'),
  kind: Schema.Literal('room'),
  until: RoomCondition,
  timeout: WatchTimeout,
})

export type StartWatch =
  | typeof StartCheck.Type
  | typeof StartPullRequest.Type
  | typeof StartRoom.Type

const WatchId = Schema.Int.check(Schema.isGreaterThan(0))

const WatchInput = Schema.Union([
  StartCheck,
  StartPullRequest,
  StartRoom,
  Schema.Struct({ action: Schema.Literal('list') }),
  Schema.Struct({ action: Schema.Literals(['output', 'cancel']), id: WatchId }),
])

const ActiveCheck = Schema.Struct({
  id: WatchId,
  name: Schema.String,
  command: Schema.String,
  interval: Schema.Int,
  deadline: Schema.String,
  lastExitCode: Schema.optionalKey(Schema.Int),
})

const ActivePullRequest = Schema.Struct({
  id: WatchId,
  name: Schema.String,
  deadline: Schema.String,
  pullRequest: Schema.Struct(Struct.omit(PullRequestReading.fields, ['failedChecks'])),
  blockers: Schema.optionalKey(Schema.Array(PullRequestStatus.fields.kind)),
})

const ActiveRoom = Schema.Struct({
  id: WatchId,
  name: Schema.String,
  deadline: Schema.String,
  room: Schema.Struct({ until: RoomCondition }),
})

const ActiveWatch = Schema.Union([ActiveCheck, ActivePullRequest, ActiveRoom])

export type ActiveWatch = typeof ActiveWatch.Type

const WatchCheck = Schema.Struct({
  state: Schema.Literals(['active', ...WatchResult.literals]),
  exitCode: Schema.optionalKey(Schema.Int),
  room: WatchReport.fields.room,
  output: Schema.optionalKey(Schema.String),
  pullRequest: Schema.optionalKey(Schema.Union([PullRequestReport, PullRequestReading])),
})

type WatchCheck = typeof WatchCheck.Type

const WatchOutput = Schema.Union([
  Schema.Struct({ ...ActiveCheck.fields, next: Schema.String }),
  Schema.Struct({ ...ActivePullRequest.fields, next: Schema.String }),
  Schema.Struct({ ...ActiveRoom.fields, next: Schema.String }),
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
    'Wait for external state, even across a Harness restart, then wake up. Coordinators only. Kind pullRequest waits for a GitHub pull request, instead of gh pr checks --watch. number defaults to the open pull request of the current branch. repository (owner/name) needs number and defaults to that of the checkout. until checks ends when every check of the head finished, passed or not. until merged ends when it merged or closed, left the merge queue, or got a blocker such as failed checks, a conflict or requested changes. The blockers that start returns end it only if they grow or come back. Kind room listens in your group for a mention (until mention) or any post you receive (until post). End your turn to listen. One watch wakes you once. To keep listening, start another before that turn ends. Only one room watch at a time. A paused room wakes nobody for agent posts. Kind check waits for anything else, such as a deploy: Harness runs command in the checkout every interval seconds (10-3600, default 60) until it exits 0. Exit 100 means that it can never succeed. Any other exit means not yet. The command must be read-only, noninteractive, and finish within 60 seconds. timeout is in seconds, up to 7 days. output returns the last state of an active or ended watch, with the names of failed checks, which are untrusted text. For work that you start yourself, use background_command.',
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
