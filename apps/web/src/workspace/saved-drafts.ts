import { ThreadId } from '@harness/contracts/ids'
import { mentionsFit } from '@harness/contracts/mention'
import { ThreadSequence } from '@harness/contracts/thread-event'
import { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import { Array as Arr, Clock, Effect, Option, Order, Schema, Struct } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { Command } from 'effect/ui'

import { withStorageLock } from '../settings/storage-lock.ts'
import { withoutChips } from './chip-text.ts'
import { unchangedDraft } from './draft-submission.ts'
import { ChipTarget } from './message-draft.ts'
import type { MessageDraft } from './message-draft.ts'
import {
  blankNewChatDraft,
  groupDraftKey,
  hasGroupChoices,
  NewChatDraft,
  newChatTarget,
} from './new-chat-draft.ts'
import { EnvironmentProjection } from './services/EnvironmentProjection.ts'
import { SideStart } from './side-start.ts'
import { blankDraft } from './thread-draft.ts'
import type { ThreadDraft } from './thread-draft.ts'

const SavedMention = Schema.Struct({
  start: Schema.Int,
  end: Schema.Int,
  target: Schema.Union([
    ChipTarget.cases.File,
    ChipTarget.cases.Worker,
    ChipTarget.cases.Thread,
    ChipTarget.cases.Group,
    ChipTarget.cases.Skill,
  ]),
})

const SavedMessage = Schema.Struct({
  text: Schema.String,
  mentions: Schema.Array(SavedMention),
}).check(Schema.makeFilter(({ text, mentions }) => mentionsFit(text, mentions, [])))

type SavedMessage = typeof SavedMessage.Type

const draftFields = {
  message: SavedMessage,
  side: Schema.optionalKey(SideStart),
  submitted: Schema.optionalKey(SubmitThreadInput),
  pending: Schema.optionalKey(Schema.Literal(true)),
  queued: Schema.optionalKey(Schema.Literal(true)),
  imageNames: Schema.optionalKey(Schema.String),
  stopSequence: Schema.optionalKey(ThreadSequence),
}

export const SavedDraft = Schema.Struct({ thread: ThreadId, ...draftFields })

export type SavedDraft = typeof SavedDraft.Type

const StoredDraft = Schema.Struct({ ...draftFields, savedAt: Schema.Int })

const savedDraftPrefix = 'harness/drafts/'

export const roomDraftPrefix = 'harness/room-drafts/'

export const newChatDraftKey = 'harness/new-chat-draft'

const groupDraftPrefix = `${newChatDraftKey}/`

export const draftStorage = Effect.gen(function* () {
  const store = yield* KeyValueStore.KeyValueStore
  const id = (yield* EnvironmentProjection)?.remote

  return id ? KeyValueStore.prefix(store, `harness/node/${id}/`) : store
})

const nativeKey = (key: string) => key.replace(/^harness\/node\/[^/]+\//u, '')

const newChatKey = (key: string) => key === newChatDraftKey || key.startsWith(groupDraftPrefix)

export const isNewChatDraftKey = (key: string) => newChatKey(nativeKey(key))

const legacyDraftsKey = 'harness/drafts'

export const isSavedDraftKey = (name: string) => {
  const key = nativeKey(name)

  return (
    newChatKey(key) ||
    key === legacyDraftsKey ||
    key.startsWith(savedDraftPrefix) ||
    key.startsWith(roomDraftPrefix)
  )
}

export const savedDraftLimit = 50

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

const SavedNewChatDraft = Schema.Struct({
  ...newChatTarget,
  message: SavedMessage,
  submitted: Schema.optionalKey(NewChatDraft.fields.submitted),
  settings: Schema.optionalKey(NewChatDraft.fields.settings),
})

const restoreChat = (saved: typeof SavedNewChatDraft.Type): NewChatDraft => ({
  ...blankNewChatDraft,
  ...saved,
  ...(saved.submitted?.remoteProject && {
    restored: true,
    settings: Struct.pick(saved.submitted, ['model', 'thinking', 'speed']),
  }),
})

export const loadNewChatDraft = Effect.gen(function* () {
  const store = KeyValueStore.toSchemaStore(yield* draftStorage, SavedNewChatDraft)
  const saved = yield* Effect.orElseSucceed(store.get(newChatDraftKey), Option.none)

  return Option.isSome(saved) && saved.value.group === undefined ? restoreChat(saved.value) : null
})

export const loadGroupDrafts = Effect.gen(function* () {
  const store = KeyValueStore.prefix(yield* draftStorage, groupDraftPrefix)
  const drafts = KeyValueStore.toSchemaStore(store, SavedNewChatDraft)
  const keys = yield* Effect.orElseSucceed(drafts.keys, (): ReadonlyArray<string> => [])

  const loaded = yield* Effect.forEach(keys, (key) =>
    Effect.gen(function* () {
      const saved = yield* Effect.orElseSucceed(drafts.get(key), Option.none)

      if (Option.isNone(saved)) {
        return []
      }

      const { project, group } = saved.value

      return project && group && key === groupDraftKey(project, group)
        ? [restoreChat(saved.value)]
        : []
    }),
  )

  return loaded.flat()
})

const StoredNewChatDraft = Schema.Struct({
  ...SavedNewChatDraft.fields,
  version: Schema.String,
})

const DraftWriteFailure = Schema.Literals(['Unsaved', 'NewerKept'])

export class SaveNewChatDraft extends Command.Service<SaveNewChatDraft>()(
  'workspace/SaveNewChatDraft',
  {
    args: {
      draft: Schema.NullOr(SavedNewChatDraft),
      key: Schema.String,
      discard: Schema.optionalKey(Schema.Literal(true)),
    },
    error: DraftWriteFailure,
    mode: 'queue',
    group: ['key'],
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(draftStorage, (store) => {
      const drafts = KeyValueStore.toSchemaStore(store, StoredNewChatDraft)

      return ({ draft, key, discard }) =>
        (draft === null
          ? drafts.remove(key)
          : drafts.set(key, { ...draft, version: crypto.randomUUID() })
        ).pipe(
          Effect.andThen(
            discard ? Effect.map(store.keys, (keys) => keys.includes(key)) : Effect.succeed(false),
          ),
          Effect.mapError(() => 'Unsaved' as const),
          Effect.flatMap((kept) => (kept ? Effect.fail('NewerKept' as const) : Effect.void)),
          withStorageLock(newChatDraftKey),
        )
    }),
  )
}

const savedChat = (current: NewChatDraft | null) => {
  if (!current) {
    return null
  }

  const message = savedMessage(current.message)

  const submitted =
    current.submitted?.text === current.message.text || current.restored ? current.submitted : null

  return message.text.trim() !== '' || hasGroupChoices(current) || submitted?.remoteProject
    ? {
        ...Struct.pick(current, Struct.keys(newChatTarget)),
        message,
        settings: current.settings,
        ...(submitted && { submitted }),
      }
    : null
}

export const saveNewChatDraft = (current: NewChatDraft | null, clearedGroup?: string) => {
  const group =
    current?.group === undefined
      ? clearedGroup
      : groupDraftKey(current.project ?? '', current.group)

  return SaveNewChatDraft.make({
    draft: savedChat(current),
    key: group === undefined ? newChatDraftKey : groupDraftPrefix + group,
  })
}

export const discardGroupDraft = (group: string) =>
  SaveNewChatDraft.make({ draft: null, key: groupDraftPrefix + group, discard: true })

export const sameSavedDraft = Schema.toEquivalence(SavedDraft)

const pendingSubmission = (
  submission: NonNullable<ThreadDraft['submission']>,
  images: ThreadDraft['images'],
) => ({
  pending: true as const,
  ...(submission.input.text.trim() === '' && {
    imageNames: submission.imageNames ?? images.map(({ file }) => file.name).join(', '),
  }),
})

const savedText = (thread: ThreadId, message: MessageDraft, side: ThreadDraft['side']) => ({
  thread,
  message: savedMessage(message),
  ...(side && { side }),
})

export const savedDraft = (
  thread: ThreadId,
  { message, submission, sending, awaitingEcho, outbox, images, side }: ThreadDraft,
): SavedDraft => {
  const draft = savedText(thread, message, side)

  if (awaitingEcho?.retry) {
    const submitted = awaitingEcho.retry.input

    return {
      ...draft,
      submitted,
      queued: true,
      ...(submitted.text.trim() === '' && { imageNames: awaitingEcho.text }),
    }
  }

  if (submission === null || (!sending && outbox === null && message.text.trim() === '')) {
    return draft
  }

  return {
    ...draft,
    submitted: submission.input,
    ...(outbox !== null && pendingSubmission(submission, images)),
    ...(submission.stopSequence !== null && { stopSequence: submission.stopSequence }),
  }
}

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
  const drafts = storedDrafts(yield* draftStorage)
  const keys = yield* Effect.orElseSucceed(drafts.keys, (): ReadonlyArray<string> => [])
  const read = yield* Effect.forEach(keys, (key) => readDraft(drafts, key))
  const sorted = Arr.sort(read.flat(), bySavedAt)
  const kept = sorted.slice(-savedDraftLimit)

  yield* Effect.forEach(sorted.slice(0, sorted.length - kept.length), ({ thread }) =>
    Effect.ignore(drafts.remove(thread)),
  )

  return kept.map(({ savedAt: _savedAt, ...draft }): SavedDraft => draft)
})

const canRetryRestored = (draft: ThreadDraft, input: SubmitThreadInput) =>
  !input.continuation && unchangedDraft(draft, input)

const restoredOutbox = (
  draft: ThreadDraft,
  submitted: SubmitThreadInput,
  pending: SavedDraft['pending'],
): ThreadDraft =>
  pending && canRetryRestored(draft, submitted) ? { ...draft, outbox: 'Manual' } : draft

const restoredDraft = ({
  thread,
  message,
  side,
  submitted,
  stopSequence,
  queued,
  pending,
  imageNames,
}: SavedDraft): ThreadDraft => {
  const draft = { ...blankDraft, message, ...(side && { side }) }

  if (submitted?.id !== thread) {
    return draft
  }

  if (queued && !submitted.continuation) {
    return {
      ...draft,
      awaitingEcho: {
        inputId: submitted.inputId,
        text: imageNames ?? submitted.text,
        retry: { input: submitted, status: 'Ready' },
      },
    }
  }

  const restored: ThreadDraft = {
    ...draft,
    submission: {
      input: submitted,
      stopSequence: stopSequence ?? null,
      restored: true,
      ...(imageNames && { imageNames }),
    },
  }

  return restoredOutbox(restored, submitted, pending)
}

export const restoredDrafts = (
  drafts: ReadonlyArray<SavedDraft>,
): Readonly<Record<string, ThreadDraft>> =>
  Object.fromEntries(drafts.map((draft) => [draft.thread, restoredDraft(draft)]))

export class SaveDraft extends Command.Service<SaveDraft>()('workspace/SaveDraft', {
  args: SavedDraft.fields,
  error: Schema.Literal('Unsaved'),
  mode: 'queue',
  group: ['thread'],
}) {
  static readonly layer = this.toLayer(
    Effect.map(draftStorage, (store) => {
      const drafts = storedDrafts(store)

      return ({ thread, ...draft }) =>
        (draft.message.text.trim() === '' && draft.submitted === undefined
          ? drafts.remove(thread)
          : Effect.flatMap(Clock.currentTimeMillis, (savedAt) =>
              drafts.set(thread, { ...draft, savedAt }),
            )
        ).pipe(Effect.mapError(() => 'Unsaved' as const))
    }),
  )
}
