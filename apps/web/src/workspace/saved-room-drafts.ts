import { mentionsFit, SubmittedMention } from '@harness/contracts/mention'
import { RoomSummary } from '@harness/contracts/room'
import { Effect, Option, Schema, Struct } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { Command } from 'effect/ui'

import { ChipTarget } from './message-draft.ts'
import { groupDraftKey } from './new-chat-draft.ts'
import { blankRoomDraft } from './room-draft.ts'
import { OutgoingPost, RoomKey, roomKey } from './room-panel.ts'
import type { RoomDraft, RoomPanel } from './room-panel.ts'
import { roomDraftPrefix } from './saved-drafts.ts'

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

export const loadRoomDrafts = Effect.gen(function* () {
  const store = KeyValueStore.prefix(yield* KeyValueStore.KeyValueStore, roomDraftPrefix)
  const drafts = KeyValueStore.toSchemaStore(store, StoredRoomDraft)
  const keys = yield* Effect.orElseSucceed(drafts.keys, (): ReadonlyArray<string> => [])

  const loaded = yield* Effect.forEach(keys.filter(validKey), (key) =>
    Effect.gen(function* () {
      const saved = yield* Effect.orElseSucceed(drafts.get(key), Option.none)

      if (Option.isNone(saved)) {
        return []
      }

      const { outgoing } = saved.value

      return outgoing === null || key === roomKey(outgoing.request) ? [{ key, ...saved.value }] : []
    }),
  )

  return loaded.flat()
})

const restored = ({ message, outgoing }: SavedRoomDraft): RoomDraft => ({
  ...blankRoomDraft,
  message,
  outgoing:
    outgoing === null ? null : { ...outgoing, status: 'Failed', reason: null, unconfirmed: true },
})

export const restoredRoomDrafts = (drafts: ReadonlyArray<SavedRoomDraft>): RoomPanel['drafts'] =>
  Object.fromEntries(drafts.map((draft) => [draft.key, restored(draft)]))

export class SaveRoomDraft extends Command.Service<SaveRoomDraft>()('workspace/SaveRoomDraft', {
  args: SavedRoomDraft.fields,
  error: Schema.Literal('Unsaved'),
  mode: 'queue',
  group: ['key'],
}) {
  static readonly layer = this.toLayer(() => Effect.fail('Unsaved'))
}
