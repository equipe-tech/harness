import { InputId, ThreadId } from '@harness/contracts/ids'
import { Effect, Layer } from 'effect'
import { KeyValueStore } from 'effect/persistence'

import { openAccess, storeAccess } from './Access.ts'
import { groupKey } from './workspace/group-key.ts'
import { blankNewChatDraft } from './workspace/new-chat-draft.ts'
import {
  discardGroupDraft,
  loadGroupDrafts,
  loadNewChatDraft,
  loadSavedDrafts,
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
  const layer = SaveNewChatDraft.layer.pipe(Layer.provide(store))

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
      discardGroupDraft(groupKey(project, group)).effect.pipe(
        Effect.match({ onSuccess: () => 'Discarded', onFailure: (failure) => failure }),
        Effect.provide(layer),
        Effect.runPromise,
      ),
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
