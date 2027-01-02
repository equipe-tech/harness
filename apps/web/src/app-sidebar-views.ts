import { AppDef } from './app-definition.ts'
import { savedFoldedGroups, savedOpenShelves } from './workspace/shell-layout.ts'
import { completedPage, isListView } from './workspace/sidebar-views.ts'

export const sidebarViewUpdates = {
  SwitchedView: AppDef.update('SwitchedView', ($, { view }) =>
    $.evolve({
      view,
      ...(isListView(view) && { listView: view }),
      viewMenu: false,
      selection: null,
      groupMenu: null,
      groupEditor: null,
    }),
  ),
  ChangedViewMenu: AppDef.update('ChangedViewMenu', ($, { open }) => $.evolve({ viewMenu: open })),
  ToggledProject: AppDef.update('ToggledProject', ($, { project }) => {
    const { collapsed } = $.model

    const next = collapsed.includes(project)
      ? collapsed.filter((item) => item !== project)
      : [...collapsed, project]

    return $.evolve({ collapsed: next }).run(savedFoldedGroups(next))
  }),
  ToggledShelf: AppDef.update('ToggledShelf', ($, { shelf }) => {
    const { openShelves } = $.model
    const open = openShelves.includes(shelf)
    const next = open ? openShelves.filter((name) => name !== shelf) : [...openShelves, shelf]

    return $.evolve({
      openShelves: next,
      ...(open && { selection: null }),
      ...(shelf === 'Completed' && { completedShown: completedPage }),
    }).run(savedOpenShelves(next))
  }),
  ShowedMoreCompleted: AppDef.update('ShowedMoreCompleted', ($) =>
    $.evolve({ completedShown: (shown) => shown + completedPage }),
  ),
}
