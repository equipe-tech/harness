import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'
import { threadStatus } from '#components/ThreadStatus'

import type { sidebarShelves } from '../sidebar-order.ts'
import { completedPage } from '../sidebar-views.ts'
import type { SidebarShelf } from '../sidebar-views.ts'

type ShelfActions<M> = {
  readonly toggledShelf: (shelf: SidebarShelf) => M
  readonly showedMoreCompleted: M
}

export const shelfGroups = <M>(
  h: Html.H<M>,
  shelves: ReturnType<typeof sidebarShelves>,
  { toggledShelf, showedMoreCompleted }: ShelfActions<M>,
) =>
  shelves.flatMap(({ name, open, threads, count, running, remaining }) => [
    {
      key: `shelf:${name}`,
      look: 'sidebar-shelf',
      threads,
      heading: () =>
        h.button
          .class('project-row')
          .attrs({ type: 'button', 'aria-expanded': `${open}` })
          .on('click', toggledShelf(name))
          .children(
            icon(h, open ? 'chevronDown' : 'chevronRight'),
            h.span.class('truncate').children(name),
            running && threadStatus(h, 'Running'),
            h.span.class('sidebar-count').children(String(count)),
          ),
    },
    ...(remaining > 0
      ? [
          {
            key: `more:${name}`,
            look: 'sidebar-shelf',
            threads: [],
            heading: () =>
              h.button
                .class('project-row')
                .attr('type', 'button')
                .on('click', showedMoreCompleted)
                .children(`Show ${Math.min(remaining, completedPage)} more`),
          },
        ]
      : []),
  ])
