import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'

import { sourcesMenu } from '../../projects/project-sources.ts'
import type { ProjectSource } from '../../projects/project-sources.ts'
import { isListView } from '../sidebar-views.ts'
import type { SidebarView } from '../sidebar-views.ts'
import { choiceMenu } from './ChoiceMenu.ts'

type HeadingState = {
  readonly view: SidebarView
  readonly listView: SidebarView
  readonly viewMenu: boolean
  readonly projectMenu: boolean
}

type HeadingActions<M> = {
  readonly switchedView: (view: SidebarView) => M
  readonly changedViewMenu: (open: boolean) => M
  readonly changedProjectMenu: (open: boolean) => M
  readonly pickedProjectSource: ((source: ProjectSource) => M) | false
  readonly preparedRepository?: M
}

const control = buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true })

const choices: ReadonlyArray<{ view: SidebarView; label: string; glyph: IconName }> = [
  { view: 'Threads', label: 'Group by project', glyph: 'folder' },
  { view: 'Activity', label: 'Group by status', glyph: 'circleCheck' },
  { view: 'Archived', label: 'Archived threads', glyph: 'archive' },
]

export const sidebarHeading = <M>(
  h: Html.H<M>,
  { view, listView, viewMenu, projectMenu }: HeadingState,
  actions: HeadingActions<M>,
) => {
  if (view === 'Inbox') {
    return h.button
      .class('shortcut', 'sidebar-back')
      .attr('type', 'button')
      .on('click', actions.switchedView(listView))
      .children(icon(h, 'chevronLeft'), 'Back to threads')
  }

  if (!isListView(view)) {
    return h.div
      .class('sidebar-heading')
      .children(
        h.button
          .class(control)
          .attrs({ type: 'button', 'aria-label': 'Back to threads' })
          .on('click', actions.switchedView(listView))
          .children(icon(h, 'chevronLeft')),
        h.h2.children(view),
      )
  }

  return h.div.class('sidebar-heading').children(
    h.h2.children(view === 'Threads' ? 'Projects' : 'Status'),
    choiceMenu(h, {
      key: 'sidebar-view-menu',
      open: viewMenu,
      label: 'View options',
      look: control,
      content: icon(h, 'list'),
      choices: choices.map(({ view: value, label, glyph }) => ({
        value,
        label,
        icon: value === view ? 'check' : glyph,
        message: actions.switchedView(value),
      })),
      changed: actions.changedViewMenu,
    }),
    actions.preparedRepository !== undefined &&
      h.button
        .class(control)
        .attrs({ type: 'button', 'aria-label': 'Prepare repository' })
        .on('click', actions.preparedRepository)
        .children(icon(h, 'folderPlus')),
    actions.pickedProjectSource !== false &&
      sourcesMenu(h, {
        key: 'sidebar-project-sources',
        open: projectMenu,
        changedOpen: actions.changedProjectMenu,
        picked: actions.pickedProjectSource,
      }),
  )
}
