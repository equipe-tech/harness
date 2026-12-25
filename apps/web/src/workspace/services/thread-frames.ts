import type { ThreadId } from '@harness/contracts/ids'
import { patchTimeline } from '@harness/contracts/timeline-patch'
import { ThreadDetail } from '@harness/contracts/workspace-rpc'
import type { ThreadFrame, Workspace } from '@harness/contracts/workspace-rpc'
import { Context, Effect, Equal, Schema, Stream } from 'effect'

export const reconnectGeneration = Schema.optionalKey(Schema.Natural)

export const WatchedThread = Schema.Struct({ ...ThreadDetail.fields, reconnectGeneration })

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
  }: Extract<ThreadFrame, { _tag: 'Patch' }>,
  generation?: number,
) => {
  const timeline =
    held.id === thread.id && held.sequence === from
      ? patchTimeline(held.timeline, patch)
      : undefined

  return (
    timeline &&
    watchedSnapshot({ ...thread, timeline, ...(workerProfiles && { workerProfiles }) }, generation)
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

const joinPart = (
  opening: ThreadDetail | undefined,
  frame: ThreadFrame,
): readonly [ThreadDetail | undefined, ReadonlyArray<ThreadFrame>] => {
  const last = !('incomplete' in frame)

  if (opening === undefined && last) {
    return [undefined, [frame]]
  }

  const thread = applyThreadFrame(opening, frame)

  if (thread === undefined) {
    return [undefined, [frame]]
  }

  return last ? [undefined, [{ _tag: 'Detail', thread }]] : [thread, []]
}

export const OpeningThread = Context.Reference<(latest: ThreadDetail) => Effect.Effect<void>>(
  'web/OpeningThread',
  { defaultValue: () => () => Effect.void },
)

export const joinThreadParts = <E, R>(frames: Stream.Stream<ThreadFrame, E, R>) =>
  frames.pipe(
    Stream.tap((frame) =>
      frame._tag === 'Detail' && frame.incomplete
        ? Effect.flatMap(OpeningThread, (opened) => opened(frame.thread))
        : Effect.void,
    ),
    Stream.mapAccum(() => undefined, joinPart),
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
