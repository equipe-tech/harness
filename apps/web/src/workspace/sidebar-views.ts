import { Schema } from 'effect'

export const SidebarView = Schema.Literals(['Threads', 'Activity', 'Inbox', 'Archived'])

export type SidebarView = typeof SidebarView.Type

const ListView = Schema.Literals(['Threads', 'Activity'])

export const isListView = Schema.is(ListView)

export const SidebarShelf = Schema.Literals(['Snoozed', 'Completed'])

export type SidebarShelf = typeof SidebarShelf.Type

export const completedPage = 10

export const sidebarViewMessages = {
  SwitchedView: { view: SidebarView },
  ChangedViewMenu: { open: Schema.Boolean },
  ToggledShelf: { shelf: SidebarShelf },
  ShowedMoreCompleted: {},
}

export const sidebarViewFields = {
  view: SidebarView,
  listView: ListView,
  viewMenu: Schema.Boolean,
  openShelves: Schema.Array(SidebarShelf),
  completedShown: Schema.Natural,
}

export const initialSidebarViews = {
  view: 'Threads',
  listView: 'Threads',
  viewMenu: false,
  openShelves: [],
  completedShown: completedPage,
} as const
