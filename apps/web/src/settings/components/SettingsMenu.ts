import type { Html } from 'effect/ui/html'

import { namedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'

import { settingsGroups } from '../settings-area.ts'
import type { SettingsArea } from '../settings-area.ts'

type SettingsMenuActions<M> = {
  readonly closed: M
  readonly picked: (area: SettingsArea) => M
  readonly closedSidebar: M
}

export const settingsMenu = <M>(
  h: Html.H<M>,
  area: SettingsArea,
  panelOpen: boolean,
  hidden: ReadonlyArray<SettingsArea>,
  actions: SettingsMenuActions<M>,
) =>
  h.aside
    .class(panelOpen ? 'sidebar sidebar-open settings-menu' : 'sidebar settings-menu')
    .attrs({ id: 'workspace-sidebar', 'aria-label': 'Settings' })
    .children(
      h.button
        .class('settings-back')
        .attrs({ type: 'button', 'aria-label': 'Close Settings' })
        .on('click', actions.closed)
        .children(icon(h, 'chevronLeft'), h.span('Settings')),
      h.button
        .class('close-sidebar')
        .attrs({ type: 'button', ...namedHint('Close settings menu') })
        .on('click', actions.closedSidebar)
        .children(icon(h, 'close')),
      h.nav
        .class('settings-nav')
        .attr('aria-label', 'Settings areas')
        .children(
          settingsGroups.map(({ label, areas }) =>
            h.div
              .key(label)
              .class('settings-group')
              .children(
                h.h2.class('settings-group-label').children(label),
                areas
                  .filter((item) => !hidden.includes(item))
                  .map((item) =>
                    h.button
                      .key(item)
                      .class('settings-item')
                      .attrs({
                        type: 'button',
                        'aria-current': item === area ? 'page' : undefined,
                      })
                      .on('click', actions.picked(item))
                      .children(item),
                  ),
              ),
          ),
        ),
    )
