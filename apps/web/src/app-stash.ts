import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Stream, Struct } from 'effect'
import { Command, Component, Subscription } from 'effect/ui'

import { sideParent } from './app-chat-thread.ts'
import { uploadImages } from './app-composer.ts'
import { AppDef } from './app-definition.ts'
import { changedDraft, savedDraftUpdates } from './app-saved-drafts.ts'
import type { AppScope } from './app-sheet.ts'
import {
  chatDraftOf,
  listedThreads,
  shortcutStashOwner,
  startedChatDraft,
  stashComposer,
} from './app-stash-composer.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { addedImages, DraftImage } from './workspace/attachment-draft.ts'
import { ChangeStash, StashOperation } from './workspace/change-stash.ts'
import { FocusComposer } from './workspace/composer-field.ts'
import { closedTrigger } from './workspace/composer-trigger.ts'
import { emptyMessage, sameMessage } from './workspace/message-draft.ts'
import type { MessageDraft } from './workspace/message-draft.ts'
import { groupDraftKey } from './workspace/new-chat-draft.ts'
import type { NewChatDraft } from './workspace/new-chat-draft.ts'
import { stashedDraftPrefix } from './workspace/saved-drafts.ts'
import {
  holdsDraft,
  isStashBusy,
  isStashOpen,
  loadedStash,
  refusedStash,
  restoreRefusal,
  settledStash,
  startedStash,
  StashOwner,
  stashRefusal,
} from './workspace/stash-panel.ts'
import type { ChatOwner, StashRefusal } from './workspace/stash-panel.ts'
import { mentionsProject, placedDraft, placeRefusal } from './workspace/stash-place.ts'
import { joinedMessage, trimmedMessage } from './workspace/stashed-draft.ts'
import type { StashContent, StashedDraft } from './workspace/stashed-draft.ts'
import { blankDraft } from './workspace/thread-draft.ts'

const saveNow = savedDraftUpdates.ElapsedDraftSaveDelay

const refused = (owner: StashOwner, reason: StashRefusal) =>
  AppDef.update(($) => $.evolve({ stash: (stash) => refusedStash(stash, owner, reason) }))

const pickedStashedDraft = AppDef.update('PickedStashedDraft', ($, { owner, id }) => {
  const { stash } = $.model
  const composer = stashComposer($, owner)
  const stashed = stash.entries.find((entry) => entry.id === id)

  if (!composer || !stashed || composer.sending || isStashBusy(stash, owner)) {
    return $.model
  }

  const { draft, place, workers } = composer
  const destination = { project: place.project ?? stashed.place.project, workers }

  const reason =
    (draft.outbox ? 'Queued' : undefined) ??
    restoreRefusal(draft, stashed) ??
    placeRefusal(stashed, destination, listedThreads($))

  if (reason !== undefined) {
    return $.combine(refused(owner, reason))
  }

  return $.evolve({ stash: startedStash(stash, owner) }).run(
    ChangeStash.make({ operation: StashOperation.Take({ id }) }).pipe(
      Command.match({
        onSuccess: ({ entries, taken }) =>
          AppMessage.TookStashedDraft({
            owner,
            entries,
            taken: taken && placedDraft(taken, destination),
            unlinked: placedDraft(stashed, destination).message !== stashed.message,
          }),
        onFailure: () => AppMessage.RefusedStash({ owner, reason: 'NotRemoved' }),
      }),
    ),
  )
})

const toggledStash = AppDef.update('ToggledStash', ($, { owner }) =>
  $.evolve({
    stash: (stash) => ({ ...stash, notice: null, open: isStashOpen(stash, owner) ? null : owner }),
  }),
)

const requestedStash = AppDef.update('RequestedStash', ($, { owner, repeated }) => {
  const { stash } = $.model
  const composer = repeated ? undefined : stashComposer($, owner)

  if (!composer || composer.sending || isStashBusy(stash, owner)) {
    return $.model
  }

  const { draft, place } = composer

  if (!holdsDraft(draft)) {
    const [only, ...others] = stash.entries

    return only && others.length === 0
      ? pickedStashedDraft($, AppMessage.PickedStashedDraft({ owner, id: only.id }))
      : toggledStash($, AppMessage.ToggledStash({ owner }))
  }

  const reason = stashRefusal(draft)

  if (reason !== undefined) {
    return $.combine(refused(owner, reason))
  }

  const content = {
    message: trimmedMessage(draft.message),
    images: draft.images.map(({ key, file }) => ({ key, file })),
    place,
  }

  return $.evolve({ stash: { ...startedStash(stash, owner), open: null } }).run(
    ChangeStash.make({ operation: StashOperation.Add({ content }) }).pipe(
      Command.match({
        onSuccess: ({ entries }) => AppMessage.SavedStash({ owner, content, entries }),
        onFailure: (failure) => AppMessage.RefusedStash({ owner, reason: failure }),
      }),
    ),
  )
})

const holdsContent = (
  draft: { readonly message: MessageDraft; readonly images: ReadonlyArray<DraftImage> } | null,
  content: StashContent,
) =>
  draft !== null &&
  sameMessage(trimmedMessage(draft.message), content.message) &&
  draft.images.length === content.images.length &&
  draft.images.every(({ key }, index) => key === content.images[index]?.key)

const showsChat = ({ chatGroup, chatProject }: AppModel, { group, project }: ChatOwner) =>
  group === null ? chatGroup === null : chatGroup === group && chatProject === project

const writtenChat = (owner: ChatOwner, draft: NewChatDraft) =>
  AppDef.update(($) => {
    const { project, group } = owner

    const chatStart = (start: number) => (showsChat($.model, owner) ? start + 1 : start)

    if (project === null || group === null) {
      return $.evolve({
        chatStart,
        newChatDraft: draft,
        newChatRevision: (revision) => revision + 1,
        newChatSave: 'Dirty',
      })
    }

    const key = groupDraftKey(project, group)
    const revision = ($.model.groupDrafts[key]?.revision ?? 0) + 1

    return $.evolve({
      chatStart,
      groupDrafts: (drafts) => ({
        ...drafts,
        [key]: { draft, revision, save: 'Dirty' as const, error: null },
      }),
    })
  })

const clearedThread = (id: ThreadId) =>
  AppDef.update(($) => {
    const draft = $.model.drafts[id] ?? blankDraft
    const kept = Struct.pick(draft, ['side', 'continuedStop', 'awaitingEcho'])

    return $.combine(
      ($) => $.evolve({ drafts: (drafts) => ({ ...drafts, [id]: { ...blankDraft, ...kept } }) }),
      changedDraft($.model, id),
      saveNow,
    )
  })

const savedStash = AppDef.update('SavedStash', ($, { owner, content, entries }) => {
  const settled = AppDef.update(($) =>
    $.evolve({
      stash: (stash) => ({
        ...loadedStash(settledStash(stash, owner), entries),
        stashed: stash.stashed + 1,
      }),
    }),
  )

  return StashOwner.match(owner, {
    Thread: ({ id }) =>
      holdsContent($.model.drafts[id] ?? null, content)
        ? $.combine(settled, clearedThread(id))
        : $.combine(settled),
    Chat: (chat) => {
      const draft = chat.group === null ? $.model.newChatDraft : chatDraftOf($.model, chat)

      return draft !== null && holdsContent(draft, content)
        ? $.combine(
            settled,
            writtenChat(chat, { ...draft, message: emptyMessage, images: [], submitted: null }),
            saveNow,
          )
        : $.combine(settled)
    },
  })
})

const restoredThread = (id: ThreadId, { message, images }: StashedDraft) =>
  AppDef.update(($) => {
    const current = $.model.drafts[id] ?? blankDraft

    const { draft, uploads } = addedImages(
      {
        ...current,
        message: joinedMessage(current.message, message),
        trigger: closedTrigger,
        recall: null,
      },
      images,
    )

    return $.combine(
      ($) =>
        $.evolve({ drafts: (drafts) => ({ ...drafts, [id]: draft }) }).run(
          ...uploadImages(id, uploads),
          ...(sideParent($, id) === undefined ? [FocusComposer.make({})] : []),
        ),
      changedDraft($.model, id),
      saveNow,
    )
  })

const restoredChat = (owner: ChatOwner, { message, images, place }: StashedDraft) =>
  AppDef.update(($) => {
    const current = startedChatDraft($, owner)
    const project = current.project ?? (mentionsProject(message) ? place.project : null)

    const draft = {
      ...current,
      project,
      message: joinedMessage(current.message, message),
      images: [...current.images, ...images.map(DraftImage.Uploading)],
    }

    return $.combine(
      ($) => $.evolve({ chatProject: (chosen) => project ?? chosen }),
      writtenChat(owner, draft),
      saveNow,
    )
  })

const tookStashedDraft = AppDef.update(
  'TookStashedDraft',
  ($, { owner, entries, taken, unlinked }) => {
    const settled = AppDef.update(($) =>
      $.evolve({
        stash: (stash) => ({ ...loadedStash(settledStash(stash, owner), entries), open: null }),
      }),
    )

    if (taken === null) {
      return $.combine(settled, refused(owner, 'Gone'))
    }

    return $.combine(
      settled,
      StashOwner.match(owner, {
        Thread: ({ id }) => restoredThread(id, taken),
        Chat: (chat) => restoredChat(chat, taken),
      }),
      ($) => (unlinked ? $.combine(refused(owner, 'Unlinked')) : $.model),
    )
  },
)

const loaded = ({ entries }: { readonly entries: ReadonlyArray<StashedDraft> }) =>
  AppMessage.LoadedStash({ entries })

export const stashUpdates = {
  RequestedStash: requestedStash,
  ToggledStash: toggledStash,
  ClosedStash: AppDef.update('ClosedStash', ($) =>
    $.evolve({ stash: (stash) => ({ ...stash, open: null, notice: null }) }),
  ),
  PickedStashedDraft: pickedStashedDraft,
  DeletedStashedDraft: AppDef.update('DeletedStashedDraft', ($, { owner, id }) =>
    $.run(
      ChangeStash.make({ operation: StashOperation.Take({ id }) }).pipe(
        Command.match({
          onSuccess: loaded,
          onFailure: () => AppMessage.RefusedStash({ owner, reason: 'NotRemoved' }),
        }),
      ),
    ),
  ),
  ChangedStashStorage: AppDef.update('ChangedStashStorage', ($) =>
    $.run(
      ChangeStash.make({ operation: StashOperation.Read() }).pipe(
        Command.match({ onSuccess: loaded, onFailure: () => Component.noop }),
      ),
    ),
  ),
  LoadedStash: AppDef.update('LoadedStash', ($, { entries }) =>
    $.evolve({ stash: (stash) => loadedStash(stash, entries) }),
  ),
  SavedStash: savedStash,
  TookStashedDraft: tookStashedDraft,
  RefusedStash: AppDef.update('RefusedStash', ($, { owner, reason }) =>
    $.combine(refused(owner, reason)),
  ),
  ExpiredStashNotice: AppDef.update('ExpiredStashNotice', ($, { sequence }) =>
    $.evolve({
      stash: (stash) => (stash.notice?.sequence === sequence ? { ...stash, notice: null } : stash),
    }),
  ),
}

export const stashShortcuts = (scope: AppScope) => {
  const owner = shortcutStashOwner(scope)

  return owner === undefined
    ? []
    : [false, true].flatMap((repeated) =>
        ['s', 'S'].map((key) => ({
          key,
          mod: true,
          shift: false,
          repeat: repeated,
          message: AppMessage.RequestedStash({ owner, repeated }),
        })),
      )
}

const storageChanges = Stream.suspend(() =>
  typeof window === 'undefined'
    ? Stream.empty
    : Stream.fromEventListener<StorageEvent>(window, 'storage').pipe(
        Stream.filter(
          ({ storageArea, key }) =>
            storageArea === window.localStorage &&
            (key === null || key.includes(stashedDraftPrefix)),
        ),
      ),
).pipe(
  Stream.map(() => AppMessage.ChangedStashStorage()),
  Stream.prepend([AppMessage.ChangedStashStorage()]),
)

export const stashSubscriptions = ({ stash: { notice } }: AppModel) => [
  Subscription.make('stash-storage', storageChanges),
  notice !== null &&
    Subscription.make(
      `stash-notice-${notice.sequence}`,
      Stream.fromEffect(
        Effect.as(
          Effect.sleep('8 seconds'),
          AppMessage.ExpiredStashNotice({ sequence: notice.sequence }),
        ),
      ),
    ),
]
