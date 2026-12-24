import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Array as Arr, Context, Deferred, Effect } from 'effect'
import type { Semaphore } from 'effect'

import type { RetainedOutput } from './retained-output.ts'
import type { ThreadStoreError } from './thread-store-error.ts'
import type { ThreadStore } from './thread-store.ts'

const empty: ReadonlySet<symbol> = new Set()

export const RunOwners = Context.Reference<ReadonlySet<symbol>>('harness/RunOwners', {
  defaultValue: () => empty,
})

export const asCommand = <A, E>(work: Effect.Effect<A, E>) =>
  Effect.provideService(work, RunOwners, empty)

export const stageBatch = (
  store: ThreadStore['Service'],
  id: ThreadId,
  events: ReadonlyArray<ThreadEventData>,
  output?: RetainedOutput,
) =>
  Effect.flatMap(store.owned(id), (owned) =>
    owned ? store.stage(id, events, output) : store.appendBatch(id, events, output),
  )

export const stageEvent = (
  store: ThreadStore['Service'],
  id: ThreadId,
  event: ThreadEventData,
  output?: RetainedOutput,
) =>
  Effect.flatMap(store.owned(id), (owned) =>
    owned
      ? Effect.map(store.stage(id, [event], output), (saved) => Arr.getUnsafe(saved, 0))
      : store.append(id, event, output),
  )

export type Confirmation = Deferred.Deferred<void, ThreadStoreError>

export const confirmed: Confirmation = Deferred.makeUnsafe()

Deferred.doneUnsafe(confirmed, Effect.void)

export const stageCall = (
  store: ThreadStore['Service'],
  id: ThreadId,
  event: Extract<ThreadEventData, { _tag: 'ToolCallStarted' }>,
) =>
  Effect.flatMap(store.owned(id), (owned) =>
    owned ? store.stageCall(id, event) : Effect.as(store.append(id, event), confirmed),
  )

export type Direct<A> = () => Effect.Effect<A, ThreadStoreError>

export const orderCommands =
  (
    token: symbol,
    gate: Semaphore.Semaphore,
    settle: Effect.Effect<boolean, ThreadStoreError>,
    refused: () => boolean,
    isolate: <A>(work: Effect.Effect<A, ThreadStoreError>) => Effect.Effect<A, ThreadStoreError>,
  ) =>
  <A>(work: Effect.Effect<A, ThreadStoreError>, direct?: Direct<A>) =>
    gate.withPermit(
      !direct
        ? work
        : Effect.flatMap(RunOwners, (owners) => {
            if (owners.has(token)) {
              return work
            }

            return Effect.andThen(
              Effect.ignore(settle),
              Effect.suspend(() => (refused() ? direct() : isolate(work))),
            )
          }),
    )
