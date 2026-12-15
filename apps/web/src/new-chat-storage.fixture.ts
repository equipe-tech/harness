import { Effect, Layer } from 'effect'
import { KeyValueStore } from 'effect/persistence'

import { openAccess } from './Access.ts'
import { blankNewChatDraft } from './workspace/new-chat-draft.ts'
import { loadNewChatDraft, SaveNewChatDraft, saveNewChatDraft } from './workspace/saved-drafts.ts'

export const openTab = () => {
  const access = openAccess()
  const store = KeyValueStore.layerStorage(() => access.storage)
  const layer = SaveNewChatDraft.layer.pipe(Layer.provide(store))

  return {
    ...access,
    load: () => loadNewChatDraft.pipe(Effect.provide(store), Effect.runPromise),
    save: (text: string | null) =>
      saveNewChatDraft(
        text === null
          ? null
          : {
              ...blankNewChatDraft,
              message: { text, mentions: [] },
            },
      ).effect.pipe(Effect.provide(layer), Effect.runPromise),
  }
}
