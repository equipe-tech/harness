import { ThreadId } from '@harness/contracts/ids'
import { mentionsFit } from '@harness/contracts/mention'
import { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import { Effect, Option, Schema } from 'effect'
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

export const savedDraftsKey = 'harness/drafts'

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

const latestDrafts = (drafts: ReadonlyArray<SavedDraft>) =>
  drafts
    .filter(
      ({ thread }, index) => drafts.findLastIndex((draft) => draft.thread === thread) === index,
    )
    .slice(-savedDraftLimit)

const withSavedDraft = (drafts: ReadonlyArray<SavedDraft>, saved: SavedDraft) =>
  latestDrafts([
    ...drafts.filter((draft) => draft.thread !== saved.thread),
    ...(isBlank(saved.message) ? [] : [saved]),
  ])

const decodedDrafts = (entries: ReadonlyArray<unknown>) =>
  latestDrafts(
    entries.flatMap((entry) => Option.toArray(Schema.decodeUnknownOption(SavedDraft)(entry))),
  )

const readDrafts = (store: KeyValueStore.KeyValueStore) =>
  KeyValueStore.toSchemaStore(store, Schema.Array(Schema.Unknown))
    .get(savedDraftsKey)
    .pipe(
      Effect.map(Option.match({ onNone: () => [], onSome: decodedDrafts })),
      Effect.orElseSucceed((): ReadonlyArray<SavedDraft> => []),
    )

export const loadSavedDrafts = Effect.flatMap(KeyValueStore.KeyValueStore, readDrafts)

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
      const saved = KeyValueStore.toSchemaStore(store, Schema.Array(SavedDraft))

      return (draft) =>
        readDrafts(store).pipe(
          Effect.flatMap((drafts) => saved.set(savedDraftsKey, withSavedDraft(drafts, draft))),
          Effect.ignore,
        )
    }),
  )
}
