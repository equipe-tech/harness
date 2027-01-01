import { ThreadId } from '@harness/contracts/ids'
import { Clock, Effect, Option, Schema, Struct } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { Command } from 'effect/ui'

import { withStorageLock } from '../settings/storage-lock.ts'
import { blankParticipantDraft, failedAttempt, ParticipantDraft } from './participants.ts'
import type { ParticipantPanel } from './participants.ts'
import { participantDraftPrefix, savedDraftLimit } from './saved-drafts.ts'

const draftFields = Struct.pick(ParticipantDraft.fields, ['text', 'target', 'form', 'outgoing'])

export const SavedParticipantDraft = Schema.Struct({ conversation: ThreadId, ...draftFields })

export type SavedParticipantDraft = typeof SavedParticipantDraft.Type

const storedDrafts = (store: KeyValueStore.KeyValueStore) =>
  KeyValueStore.toSchemaStore(
    KeyValueStore.prefix(store, participantDraftPrefix),
    Schema.Struct({ ...draftFields, savedAt: Schema.Int }),
  )

const deletionMark = 'deleted'

const retainedDrafts = (drafts: ReturnType<typeof storedDrafts>, keys: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const loaded = yield* Effect.forEach(keys, (key) =>
      Effect.map(Effect.orElseSucceed(drafts.get(key), Option.none), (saved) =>
        Option.isSome(saved) && key !== ''
          ? [{ conversation: ThreadId.make(key), ...saved.value }]
          : [],
      ),
    )

    const sorted = loaded.flat().sort((left, right) => left.savedAt - right.savedAt)

    const evicted = new Set(sorted.filter(({ outgoing }) => !outgoing).slice(0, -savedDraftLimit))

    yield* Effect.forEach(evicted, ({ conversation }) => Effect.ignore(drafts.remove(conversation)))

    return sorted
      .filter((entry) => !evicted.has(entry))
      .map(({ savedAt: _savedAt, ...draft }): SavedParticipantDraft => draft)
  })

export const loadParticipantDrafts = Effect.gen(function* () {
  const drafts = storedDrafts(yield* KeyValueStore.KeyValueStore)

  return yield* Effect.flatMap(drafts.keys, (keys) => retainedDrafts(drafts, keys)).pipe(
    withStorageLock(participantDraftPrefix),
    Effect.orElseSucceed((): ReadonlyArray<SavedParticipantDraft> => []),
  )
})

const interrupted = <Attempt extends { readonly status: string }>(attempt: Attempt) =>
  attempt.status === 'Saving' || attempt.status === 'Sending'
    ? { ...attempt, ...failedAttempt('Unavailable') }
    : attempt

export const restoredParticipantDrafts = (
  saved: ReadonlyArray<SavedParticipantDraft>,
): ParticipantPanel['drafts'] =>
  Object.fromEntries(
    saved.map(({ conversation, form, outgoing, ...draft }) => [
      conversation,
      {
        ...blankParticipantDraft,
        ...draft,
        form: form && interrupted(form),
        outgoing: outgoing && interrupted(outgoing),
      },
    ]),
  )

const unsaved = (): 'Unsaved' => 'Unsaved'

export class SaveParticipantDraft extends Command.Service<SaveParticipantDraft>()(
  'workspace/SaveParticipantDraft',
  {
    args: {
      ...SavedParticipantDraft.fields,
      deleted: Schema.optionalKey(Schema.Literal(true)),
    },
    error: Schema.Literal('Unsaved'),
    mode: 'queue',
    group: ['conversation'],
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(KeyValueStore.KeyValueStore, (store) => {
      const drafts = storedDrafts(store)
      const records = KeyValueStore.prefix(store, participantDraftPrefix)

      return ({ conversation, deleted, ...draft }) =>
        Effect.gen(function* () {
          if (deleted) {
            return yield* records.set(conversation, deletionMark)
          }

          if ((yield* records.get(conversation)) === deletionMark) {
            return
          }

          if (draft.text.trim() === '' && !draft.target && !draft.form && !draft.outgoing) {
            return yield* drafts.remove(conversation)
          }

          const savedAt = yield* Clock.currentTimeMillis

          yield* drafts.set(conversation, { ...draft, savedAt })

          const keys = yield* drafts.keys

          if (keys.length > savedDraftLimit) {
            yield* retainedDrafts(drafts, keys)
          }
        }).pipe(Effect.mapError(unsaved), withStorageLock(participantDraftPrefix))
    }),
  )
}
