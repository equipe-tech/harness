import { AppDef } from './app-definition.ts'
import { completedPage, isListView } from './workspace/sidebar-views.ts'

export const sidebarViewUpdates = {
  SwitchedView: AppDef.update('SwitchedView', ($, { view }) =>
    $.evolve({
      view,
      ...(isListView(view) && { listView: view }),
      viewMenu: false,
      search: null,
      selection: null,
      groupMenu: null,
      groupEditor: null,
    }),
  ),
  ChangedViewMenu: AppDef.update('ChangedViewMenu', ($, { open }) => $.evolve({ viewMenu: open })),
  ToggledShelf: AppDef.update('ToggledShelf', ($, { shelf }) => {
    const open = $.model.openShelves.includes(shelf)

    return $.evolve({
      openShelves: (current) =>
        open ? current.filter((name) => name !== shelf) : [...current, shelf],
      ...(open && { selection: null }),
      ...(shelf === 'Completed' && { completedShown: completedPage }),
    })
  }),
  ShowedMoreCompleted: AppDef.update('ShowedMoreCompleted', ($) =>
    $.evolve({ completedShown: (shown) => shown + completedPage }),
  ),
}
