import { ThreadId } from '@harness/contracts/ids'
import { mentionsFit } from '@harness/contracts/mention'
import { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import { Array as Arr, Clock, Effect, Option, Order, Schema } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { Command } from 'effect/ui'

import { withoutChips } from './chip-text.ts'
import { ChipTarget } from './message-draft.ts'
import type { MessageDraft } from './message-draft.ts'
import { blankDraft } from './thread-draft.ts'
import type { ThreadDraft } from './thread-draft.ts'

const SavedMention = Schema.Struct({
  start: Schema.Int,
  end: Schema.Int,
  target: Schema.Union([ChipTarget.cases.File, ChipTarget.cases.Worker, ChipTarget.cases.Skill]),
})

const SavedMessage = Schema.Struct({
  text: Schema.String,
  mentions: Schema.Array(SavedMention),
}).check(Schema.makeFilter(({ text, mentions }) => mentionsFit(text, mentions, [])))

type SavedMessage = typeof SavedMessage.Type

export const SavedDraft = Schema.Struct({
  thread: ThreadId,
  message: SavedMessage,
  submitted: Schema.optionalKey(SubmitThreadInput),
})

type SavedDraft = typeof SavedDraft.Type

const StoredDraft = Schema.Struct({
  message: SavedMessage,
  submitted: Schema.optionalKey(SubmitThreadInput),
  savedAt: Schema.Int,
})

const savedDraftPrefix = 'harness/drafts/'

const legacyDraftsKey = 'harness/drafts'

export const isSavedDraftKey = (key: string) =>
  key === legacyDraftsKey || key.startsWith(savedDraftPrefix)

const savedDraftLimit = 50

export const draftSaveDelay = '500 millis'

const isImage = ChipTarget.is('Image')

export const savedMessage = (message: MessageDraft): SavedMessage => {
  const kept = withoutChips(message, isImage)

  return {
    text: kept.text,
    mentions: kept.mentions.flatMap(({ start, end, target }) =>
      isImage(target) ? [] : [{ start, end, target }],
    ),
  }
}

export const sameSavedDraft = Schema.toEquivalence(SavedDraft)

const isBlank = ({ text }: SavedMessage) => text.trim() === ''

const storedDrafts = (store: KeyValueStore.KeyValueStore) =>
  KeyValueStore.toSchemaStore(KeyValueStore.prefix(store, savedDraftPrefix), StoredDraft)

const bySavedAt = Order.mapInput(Order.Number, ({ savedAt }: typeof StoredDraft.Type) => savedAt)

const readDraft = (drafts: KeyValueStore.SchemaStore<typeof StoredDraft>, key: string) =>
  Option.match(Schema.decodeUnknownOption(ThreadId)(key), {
    onNone: () => Effect.succeed([]),
    onSome: (thread) =>
      drafts.get(key).pipe(
        Effect.map(Option.match({ onNone: () => [], onSome: (draft) => [{ ...draft, thread }] })),
        Effect.orElseSucceed(() => []),
      ),
  })

export const loadSavedDrafts = Effect.gen(function* () {
  const drafts = storedDrafts(yield* KeyValueStore.KeyValueStore)
  const keys = yield* Effect.orElseSucceed(drafts.keys, (): ReadonlyArray<string> => [])
  const read = yield* Effect.forEach(keys, (key) => readDraft(drafts, key))
  const sorted = Arr.sort(read.flat(), bySavedAt)
  const kept = sorted.slice(-savedDraftLimit)

  yield* Effect.forEach(sorted.slice(0, sorted.length - kept.length), ({ thread }) =>
    Effect.ignore(drafts.remove(thread)),
  )

  return kept.map(({ thread, message, submitted }): SavedDraft => ({
    thread,
    message,
    ...(submitted !== undefined && { submitted }),
  }))
})

export const restoredDrafts = (
  drafts: ReadonlyArray<SavedDraft>,
): Readonly<Record<string, ThreadDraft>> =>
  Object.fromEntries(
    drafts.map(({ thread, message, submitted }) => [
      thread,
      { ...blankDraft, message, submitted: submitted ?? null },
    ]),
  )

export class SaveDraft extends Command.Service<SaveDraft>()('workspace/SaveDraft', {
  args: SavedDraft.fields,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(
    Effect.map(KeyValueStore.KeyValueStore, (store) => {
      const drafts = storedDrafts(store)

      return ({ thread, message, submitted }) =>
        Effect.ignore(
          isBlank(message)
            ? drafts.remove(thread)
            : Effect.flatMap(Clock.currentTimeMillis, (savedAt) =>
                drafts.set(thread, {
                  message,
                  ...(submitted !== undefined && { submitted }),
                  savedAt,
                }),
              ),
        )
    }),
  )
}
