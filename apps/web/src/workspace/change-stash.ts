import { Array as Arr, Clock, Effect, Option, Order, Schema } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { Command, UiSchema } from 'effect/ui'

import { withStorageLock } from '../settings/storage-lock.ts'
import { stashedDraftPrefix } from './saved-drafts.ts'
import {
  openedStash,
  StashContent,
  StashedDraft,
  StoredStash,
  storedStash,
  withStashedFiles,
} from './stashed-draft.ts'
import { fittedImages } from './stashed-images.ts'

export const stashLimit = 100

export const StashOperation = UiSchema.TaggedEnum({
  Read: {},
  Add: { content: StashContent },
  Take: { id: Schema.NonEmptyString },
})

export const StashFailure = Schema.Literals(['Unsaved', 'Full', 'ImageTooLarge', 'ImageUnreadable'])

export type StashFailure = typeof StashFailure.Type

export const StashEntries = Schema.Array(StashedDraft)

const newestFirst = Order.flip(Order.mapInput(Order.Number, ({ savedAt }: StashedDraft) => savedAt))

const stashStore = (store: KeyValueStore.KeyValueStore) => {
  const stash = KeyValueStore.toSchemaStore(
    KeyValueStore.prefix(store, stashedDraftPrefix),
    StoredStash,
  )

  const opened = new Map<string, StashedDraft>()

  const entry = (id: string) => {
    const known = opened.get(id)

    return known === undefined
      ? stash.get(id).pipe(
          Effect.orElseSucceed(Option.none),
          Effect.map((saved) =>
            Option.toArray(saved).map((stored) => {
              const draft = openedStash(id, stored)

              opened.set(id, draft)

              return draft
            }),
          ),
        )
      : Effect.succeed([known])
  }

  const read = Effect.gen(function* () {
    const keys = yield* stash.keys
    const entries = yield* Effect.forEach(keys, entry)

    for (const id of opened.keys()) {
      if (!keys.includes(id)) {
        opened.delete(id)
      }
    }

    return Arr.sort(entries.flat(), newestFirst)
  })

  const add = (content: StashContent) =>
    Effect.gen(function* () {
      const images = yield* fittedImages(content.images)

      return yield* Effect.gen(function* () {
        const keys = yield* stash.keys

        if (keys.length >= stashLimit) {
          return yield* Effect.fail('Full' as const)
        }

        const [newest] = yield* read
        const now = yield* Clock.currentTimeMillis

        const draft = {
          id: crypto.randomUUID(),
          savedAt: Math.max(now, (newest?.savedAt ?? 0) + 1),
          ...withStashedFiles(
            content,
            images.map(({ key, file }) => ({ key, file })),
          ),
        }

        yield* stash.set(
          draft.id,
          storedStash(
            draft,
            images.map(({ key, file, bytes }) => ({
              key,
              name: file.name,
              type: file.type,
              bytes,
            })),
          ),
        )

        opened.set(draft.id, draft)

        return { entries: yield* read, taken: null }
      }).pipe(withStorageLock(stashedDraftPrefix))
    })

  const take = (id: string) =>
    Effect.gen(function* () {
      const entries = yield* read
      const taken = entries.find((draft) => draft.id === id) ?? null

      if (taken !== null) {
        yield* stash.remove(id)
      }

      return { entries: entries.filter((draft) => draft !== taken), taken }
    }).pipe(withStorageLock(stashedDraftPrefix))

  return { add, take, read: Effect.map(read, (entries) => ({ entries, taken: null })) }
}

export class ChangeStash extends Command.Service<ChangeStash>()('workspace/ChangeStash', {
  args: { operation: StashOperation },
  success: Schema.Struct({ entries: StashEntries, taken: Schema.NullOr(StashedDraft) }),
  error: StashFailure,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(
    Effect.map(KeyValueStore.KeyValueStore, (store) => {
      const stash = stashStore(store)

      return ({ operation }) =>
        StashOperation.match(operation, {
          Read: () => stash.read,
          Add: ({ content }) => stash.add(content),
          Take: ({ id }) => stash.take(id),
        }).pipe(
          Effect.mapError((error): StashFailure =>
            Schema.is(StashFailure)(error) ? error : 'Unsaved',
          ),
        )
    }),
  )
}
