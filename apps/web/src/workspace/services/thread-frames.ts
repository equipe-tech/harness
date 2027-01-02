import type { ThreadId } from '@harness/contracts/ids'
import { patchTimeline } from '@harness/contracts/timeline-patch'
import { ThreadDetail } from '@harness/contracts/workspace-rpc'
import type { ThreadFrame, ThreadPart, Workspace } from '@harness/contracts/workspace-rpc'
import { Context, Effect, Equal, Schema, Stream } from 'effect'

import { withoutCutRun } from '../run-folds.ts'

export const reconnectGeneration = Schema.optionalKey(Schema.Natural)

export const WatchedThread = Schema.Struct({
  ...ThreadDetail.fields,
  reconnectGeneration,
  retrying: Schema.optionalKey(Schema.Literal(true)),
})

type Watched = typeof WatchedThread.Type

export const watchedSnapshot = <A extends Workspace | ThreadDetail>(
  snapshot: A,
  generation?: number,
) => (generation ? { ...snapshot, reconnectGeneration: generation } : snapshot)

const threadSnapshot = (previous: ThreadDetail | undefined, next: ThreadDetail) => {
  if (previous?.id !== next.id) {
    return next
  }

  const timeline = next.timeline.map((entry, index) => {
    const current = previous.timeline[index]

    return current !== undefined && Equal.equals(current, entry) ? current : entry
  })

  const unchanged =
    timeline.length === previous.timeline.length &&
    timeline.every((entry, index) => entry === previous.timeline[index])

  return { ...next, timeline: unchanged ? previous.timeline : timeline }
}

const patchedSnapshot = (
  held: ThreadDetail,
  {
    from,
    thread,
    timeline: patch,
    workerProfiles = held.workerProfiles,
    taskList = held.taskList,
  }: Extract<ThreadFrame, { _tag: 'Patch' }>,
  generation?: number,
) => {
  const timeline =
    held.id === thread.id && held.sequence === from
      ? patchTimeline(held.timeline, patch)
      : undefined

  return (
    timeline &&
    watchedSnapshot(
      {
        ...thread,
        timeline,
        ...(workerProfiles && { workerProfiles }),
        ...(taskList && { taskList }),
      },
      generation,
    )
  )
}

const readSnapshot = (
  thread: Watched,
  { id, sequence, status }: Extract<ThreadFrame, { _tag: 'Metadata' }>,
): Watched => {
  const previous = status === 'Done' ? 'Idle' : 'Done'

  return thread.id === id && thread.sequence === sequence && thread.status === previous
    ? { ...thread, status }
    : thread
}

const failureReadSnapshot = (
  thread: Watched,
  { id, sequence, unseenFailure }: Extract<ThreadFrame, { _tag: 'FailureRead' }>,
): Watched =>
  thread.id === id && thread.sequence === sequence && thread.alert?.kind === 'Failed'
    ? { ...thread, unseenFailure }
    : thread

export const applyThreadFrame = (
  thread: Watched | undefined,
  frame: ThreadFrame,
  generation?: number,
): Watched | undefined => {
  if (frame._tag === 'Detail') {
    return watchedSnapshot(threadSnapshot(thread, frame.thread), generation)
  }

  if (thread === undefined) {
    return
  }

  if (frame._tag === 'Patch') {
    return patchedSnapshot(thread, frame, generation)
  }

  if (frame._tag === 'Metadata') {
    return readSnapshot(thread, frame)
  }

  if (frame._tag === 'FailureRead') {
    return failureReadSnapshot(thread, frame)
  }

  const { streaming = '', ...detail } = thread
  const updated = streaming.slice(0, frame.from) + frame.text

  return updated === '' ? detail : { ...detail, streaming: updated }
}

export const PartialThread = Schema.Struct({
  ...ThreadDetail.fields,
  incomplete: Schema.optionalKey(Schema.Literal(true)),
})

export const OpeningThread = Context.Reference<
  (latest: typeof PartialThread.Type | undefined) => Effect.Effect<void>
>('web/OpeningThread', { defaultValue: () => () => Effect.void })

export const ThreadAttemptFailed = Context.Reference<Effect.Effect<void>>(
  'web/ThreadAttemptFailed',
  {
    defaultValue: () => Effect.void,
  },
)

type Joined = Effect.Effect<
  readonly [held: string | undefined, frames: ReadonlyArray<ThreadFrame>],
  Schema.SchemaError
>

const decodeThread = Schema.decodeEffect(Schema.fromJsonString(ThreadDetail))

export const joinThreadParts = <E, R>(frames: Stream.Stream<ThreadFrame | ThreadPart, E, R>) =>
  Stream.mapAccumEffect(
    frames,
    (): string | undefined => undefined,
    (held, frame): Joined => {
      switch (frame._tag) {
        case 'Latest': {
          const timeline = withoutCutRun(frame.thread.timeline)

          return OpeningThread.use((open) =>
            open({ ...frame.thread, timeline, incomplete: true }),
          ).pipe(Effect.as(['', []]))
        }
        case 'Part': {
          const text = (held ?? '') + frame.text
          const retire = OpeningThread.use((open) => open(undefined))

          const joined: Joined = frame.last
            ? Effect.map(decodeThread(text), (thread) => [undefined, [{ _tag: 'Detail', thread }]])
            : Effect.succeed([text, []])

          return held === undefined ? Effect.andThen(retire, joined) : joined
        }
        default:
          return Effect.succeed([held, [frame]])
      }
    },
  )

type Followed = {
  readonly latest: Watched | undefined
  readonly generation: number | undefined
}

export const followThreadFrame = (
  id: ThreadId,
  { latest, generation }: Followed,
  frame: ThreadFrame,
  detailGeneration: (previous: number | undefined, firstDetail: boolean) => number,
): Followed | 'Gap' | 'Stale' => {
  if (frame._tag !== 'Detail' && frame._tag !== 'Patch') {
    return { latest: applyThreadFrame(latest, frame, generation), generation }
  }

  if (frame.thread.id !== id || frame.thread.sequence < (latest?.sequence ?? 0)) {
    return 'Stale'
  }

  const next = detailGeneration(generation, latest === undefined)
  const applied = applyThreadFrame(latest, frame, next)

  return applied ? { latest: applied, generation: next } : 'Gap'
}
