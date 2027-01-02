import type { H } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { stashBadge, stashTray } from './workspace/components/StashTray.ts'
import { isStashOpen } from './workspace/stash-panel.ts'
import type { StashOwner } from './workspace/stash-panel.ts'

export const stashSlots = (h: H, { stash, sidebarNow }: AppModel, owner: StashOwner) => {
  const { entries, stashed } = stash

  const actions = {
    toggled: AppMessage.ToggledStash({ owner }),
    closed: AppMessage.ClosedStash(),
    picked: (id: string) => AppMessage.PickedStashedDraft({ owner, id }),
    deleted: (id: string) => AppMessage.DeletedStashedDraft({ owner, id }),
  }

  if (isStashOpen(stash, owner)) {
    return { badge: undefined, tray: stashTray(h, entries, sidebarNow, actions) }
  }

  return {
    badge:
      entries.length === 0 ? undefined : stashBadge(h, { count: entries.length, stashed }, actions),
    tray: undefined,
  }
}
