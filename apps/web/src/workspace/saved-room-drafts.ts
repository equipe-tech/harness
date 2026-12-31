import { mentionsFit, SubmittedMention } from '@harness/contracts/mention'
import { RoomSummary } from '@harness/contracts/room'
import { Clock, Effect, Option, Schema, Struct } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { Command } from 'effect/ui'

import { withStorageLock } from '../settings/storage-lock.ts'
import { ChipTarget } from './message-draft.ts'
import type { MessageDraft } from './message-draft.ts'
import { groupDraftKey } from './new-chat-draft.ts'
import { blankRoomDraft, roomMarks } from './room-draft.ts'
import { OutgoingPost, RoomKey, roomKey } from './room-panel.ts'
import type { RoomDraft, RoomPanel } from './room-panel.ts'
import { roomDraftPrefix, savedDraftLimit } from './saved-drafts.ts'

const message = Schema.Struct({
  text: Schema.String,
  mentions: Schema.Array(
    Schema.Struct({ ...SubmittedMention.fields, target: ChipTarget.cases.Thread }),
  ),
}).check(Schema.makeFilter(({ text, mentions }) => mentionsFit(text, mentions, [])))

const StoredRoomDraft = Schema.Struct({
  message,
  outgoing: Schema.NullOr(
    Schema.Struct({
      ...Struct.pick(OutgoingPost.fields, ['request', 'since']),
      unsaved: Schema.optionalKey(Schema.Literal(true)),
      message,
    }),
  ),
})

export const SavedRoomDraft = Schema.Struct({ key: RoomKey, ...StoredRoomDraft.fields })

export type SavedRoomDraft = typeof SavedRoomDraft.Type

const decodedKey = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Tuple([RoomSummary.fields.project, RoomSummary.fields.group])),
)

const validKey = (key: string) => {
  const parts = decodedKey(key)

  return Option.isSome(parts) && groupDraftKey(...parts.value) === key
}

const storedDrafts = (store: KeyValueStore.KeyValueStore) =>
  KeyValueStore.toSchemaStore(
    KeyValueStore.prefix(store, roomDraftPrefix),
    Schema.Struct({ ...StoredRoomDraft.fields, savedAt: Schema.optionalKey(Schema.Int) }),
  )

const retainedDrafts = (drafts: ReturnType<typeof storedDrafts>, keys: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const loaded = yield* Effect.forEach(keys.filter(validKey), (key) =>
      Effect.gen(function* () {
        const saved = yield* Effect.orElseSucceed(drafts.get(key), Option.none)

        if (Option.isNone(saved)) {
          return []
        }

        const { outgoing } = saved.value

        return outgoing === null || key === roomKey(outgoing.request)
          ? [{ key, ...saved.value }]
          : []
      }),
    )

    const sorted = loaded.flat().sort((a, b) => (a.savedAt ?? 0) - (b.savedAt ?? 0))

    const evicted = new Set(sorted.filter(({ outgoing }) => !outgoing).slice(0, -savedDraftLimit))

    yield* Effect.forEach(evicted, ({ key }) => Effect.ignore(drafts.remove(key)))

    return sorted
      .filter((entry) => !evicted.has(entry))
      .map(({ savedAt: _savedAt, ...draft }) => draft)
  })

export const loadRoomDrafts = Effect.gen(function* () {
  const drafts = storedDrafts(yield* KeyValueStore.KeyValueStore)
  const keys = yield* Effect.orElseSucceed(drafts.keys, (): ReadonlyArray<string> => [])

  return yield* retainedDrafts(drafts, keys)
})

const restored = ({ message, outgoing }: SavedRoomDraft): RoomDraft => ({
  ...blankRoomDraft,
  message,
  outgoing:
    outgoing === null
      ? null
      : {
          request: outgoing.request,
          message: outgoing.message,
          since: outgoing.since,
          status: 'Failed',
          reason: outgoing.unsaved ? { reason: 'Unsaved' } : null,
          unconfirmed: !outgoing.unsaved,
        },
})

export const restoredRoomDrafts = (drafts: ReadonlyArray<SavedRoomDraft>): RoomPanel['drafts'] =>
  Object.fromEntries(drafts.map((draft) => [draft.key, restored(draft)]))

const storedMessage = (draft: MessageDraft) => ({ text: draft.text, mentions: roomMarks(draft) })

export const savedRoomDraft = (key: string, draft: RoomDraft): SavedRoomDraft => {
  const { outgoing } = draft

  return {
    key,
    message: storedMessage(draft.message),
    outgoing: outgoing && {
      request: outgoing.request,
      since: outgoing.since,
      message: storedMessage(outgoing.message),
      ...(outgoing.reason?.reason === 'Unsaved' && { unsaved: true }),
    },
  }
}

const unsaved = (): 'Unsaved' => 'Unsaved'

export class SaveRoomDraft extends Command.Service<SaveRoomDraft>()('workspace/SaveRoomDraft', {
  args: SavedRoomDraft.fields,
  error: Schema.Literal('Unsaved'),
  mode: 'queue',
  group: ['key'],
}) {
  static readonly layer = this.toLayer(
    Effect.map(KeyValueStore.KeyValueStore, (store) => {
      const drafts = storedDrafts(store)

      return ({ key, ...draft }) =>
        Effect.gen(function* () {
          if (!draft.outgoing && draft.message.text.trim() === '') {
            return yield* drafts.remove(key)
          }

          const savedAt = yield* Clock.currentTimeMillis

          yield* drafts.set(key, { ...draft, savedAt })

          const keys = yield* drafts.keys

          if (keys.length > savedDraftLimit) {
            yield* retainedDrafts(drafts, keys)
          }
        }).pipe(Effect.mapError(unsaved), withStorageLock(roomDraftPrefix))
    }),
  )
}
