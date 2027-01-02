import { InputId, ThreadId } from '@harness/contracts/ids'
import { Effect, Layer } from 'effect'
import { KeyValueStore } from 'effect/persistence'

import { openAccess, storeAccess } from './Access.ts'
import { blankNewChatDraft, groupDraftKey } from './workspace/new-chat-draft.ts'
import {
  discardGroupDraft,
  loadGroupDrafts,
  loadNewChatDraft,
  loadSavedDrafts,
  OwnsDraft,
  saveCaptainDraft,
  SaveDraft,
  SaveNewChatDraft,
  saveNewChatDraft,
} from './workspace/saved-drafts.ts'

export const openTab = (session?: string, workspace?: string) => {
  if (session && workspace) {
    storeAccess(session, workspace)
  }

  const access = openAccess()
  const store = KeyValueStore.layerStorage(() => access.storage)

  const layer = SaveNewChatDraft.layer.pipe(
    Layer.provide([store, Layer.succeed(OwnsDraft, access.ownsDraft)]),
  )

  return {
    ...access,
    loadThreads: () => loadSavedDrafts.pipe(Effect.provide(store), Effect.runPromise),
    queue: (text: string) => {
      const id = ThreadId.make('shared-thread')

      return SaveDraft.make({
        thread: id,
        message: { text, mentions: [] },
        pending: true,
        submitted: { id, inputId: InputId.make('same-id'), text },
      }).effect.pipe(Effect.provide(SaveDraft.layer), Effect.provide(store), Effect.runPromise)
    },
    load: () => loadNewChatDraft.pipe(Effect.provide(store), Effect.runPromise),
    loadGroups: () => loadGroupDrafts.pipe(Effect.provide(store), Effect.runPromise),
    discard: ({ project, group }: { readonly project: string; readonly group: string }) =>
      discardGroupDraft(groupDraftKey(project, group)).effect.pipe(
        Effect.match({ onSuccess: () => 'Discarded', onFailure: (failure) => failure }),
        Effect.provide(layer),
        Effect.runPromise,
      ),
    appoint: (text: string) => {
      const project = '/atlas'

      return saveCaptainDraft({
        ...blankNewChatDraft,
        project,
        captain: {},
        message: { text, mentions: [] },
        submitted: {
          inputId: InputId.make('appointed'),
          text,
          project,
          checkout: { _tag: 'Current' },
          model: 'sol',
          thinking: 'low',
          speed: 'standard',
        },
      }).effect.pipe(
        Effect.match({ onSuccess: () => 'Saved', onFailure: (failure) => failure }),
        Effect.provide(layer),
        Effect.runPromise,
      )
    },
    save: (text: string | null, target?: { readonly project: string; readonly group: string }) =>
      saveNewChatDraft(
        text === null
          ? null
          : {
              ...blankNewChatDraft,
              ...target,
              message: { text, mentions: [] },
            },
      ).effect.pipe(Effect.provide(layer), Effect.runPromise),
  }
}
