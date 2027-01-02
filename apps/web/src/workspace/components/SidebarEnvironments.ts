import type { View } from 'effect/ui'

import { isListView } from '../sidebar-views.ts'
import type { SidebarView } from '../sidebar-views.ts'

export type SidebarEnvironments<M> = {
  readonly before: View.Input<M, never>
  readonly active: View.Input<M, never>
  readonly after: View.Input<M, never>
  readonly inbox: ReadonlyArray<View.Content<M, never>>
  readonly attention: number
  readonly trusted: boolean
}

export const environmentPlaces = <M>(
  environments: SidebarEnvironments<M> | undefined,
  view: SidebarView,
) => {
  if (environments === undefined) {
    return {
      before: undefined,
      active: undefined,
      after: undefined,
      marker: undefined,
      attention: 0,
      trusted: true,
      needsUser: false,
    }
  }

  const { before, active, after, inbox, attention, trusted } = environments
  const listed = isListView(view)

  return {
    before: listed && before,
    active,
    after: listed ? after : view === 'Inbox' && inbox,
    marker: '',
    attention,
    trusted,
    needsUser: inbox.length > 0,
  }
}
