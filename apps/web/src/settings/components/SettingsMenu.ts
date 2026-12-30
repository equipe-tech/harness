import type { Html } from 'effect/ui/html'
import { Combobox } from 'effect/ui/kit'

import { namedHint } from '#components/ControlHint'
import { gitHubMark, icon } from '#components/Icon'
import type { IconName } from '#components/Icon'
import { inputClass } from '#components/Input'

import { settingsGroups } from '../settings-area.ts'
import type { SettingsArea } from '../settings-area.ts'
import { searchSettings } from '../settings-search.ts'
import type { SettingMatch } from '../settings-search.ts'

type SettingsMenu = {
  readonly area: SettingsArea
  readonly search: string
  readonly panelOpen: boolean
  readonly hidden: ReadonlyArray<SettingsArea>
  readonly preview: boolean
}

type SettingsMenuActions<M> = {
  readonly closed: M
  readonly picked: (area: SettingsArea) => M
  readonly searched: (text: string) => M
  readonly found: (match: SettingMatch) => M
  readonly closedSidebar: M
}

const matchKey = ({ area, target }: SettingMatch) => `${area}:${target ?? ''}`

const areaIcons: Record<Exclude<SettingsArea, 'Git & GitHub'>, IconName> = {
  Appearance: 'palette',
  Chat: 'message',
  Notifications: 'bell',
  Terminal: 'terminal',
  Providers: 'key',
  Usage: 'chartPie',
  Models: 'sparkles',
  Threads: 'listTodo',
  Memory: 'brain',
  Projects: 'folder',
  Worktrees: 'worktree',
  Server: 'server',
  Experimental: 'flask',
  Updates: 'download',
}

const areaIcon = <M>(h: Html.H<M>, area: SettingsArea) =>
  area === 'Git & GitHub' ? gitHubMark(h) : icon(h, areaIcons[area])

const settingsSearch = <M>(
  h: Html.H<M>,
  search: string,
  matches: ReadonlyArray<SettingMatch>,
  { searched, found }: SettingsMenuActions<M>,
) => {
  const settings = new Map(matches.map((match) => [matchKey(match), match]))

  return Combobox(h, {
    key: 'settings-search',
    props: {
      open: false,
      inline: true,
      value: null,
      inputValue: search,
      items: matches.map((match) => ({ value: matchKey(match), label: match.title })),
      filter: 'none',
      autoHighlight: true,
    },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => undefined,
      Picked: ({ value }) => {
        const match = typeof value === 'string' ? settings.get(value) : undefined

        return match && found(match)
      },
      RequestedInputValue: ({ inputValue, reason }) =>
        reason === 'item-press' ? undefined : searched(inputValue),
      Highlighted: () => undefined,
      Settled: () => undefined,
    },
    view: (combobox) =>
      h.div.class('settings-search').children(
        combobox.input(h.input.class(inputClass({ size: 'sm' }))).attrs({
          type: 'search',
          'aria-label': 'Search settings',
          placeholder: 'Search settings',
          spellcheck: 'false',
        }),
        matches.length > 0 &&
          combobox
            .list(h.div.class('settings-matches').attr('aria-label', 'Matching settings'))
            .children(
              matches.map((match) =>
                combobox
                  .item({ element: h.div.class('settings-match'), value: matchKey(match) })
                  .children(
                    areaIcon(h, match.area),
                    h.span
                      .class('settings-match-text')
                      .children(
                        h.span.class('truncate').children(match.title),
                        match.target !== null &&
                          h.span.class('settings-match-area truncate').children(match.area),
                      ),
                  ),
              ),
            ),
        search.trim() !== '' &&
          matches.length === 0 &&
          h.p.class('search-empty').attr('role', 'status').children('No matching settings.'),
      ),
  })
}

const areaList = <M>(
  h: Html.H<M>,
  { area, hidden }: SettingsMenu,
  picked: (area: SettingsArea) => M,
) =>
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
                  .on('click', picked(item))
                  .children(areaIcon(h, item), item),
              ),
          ),
      ),
    )

export const settingsMenu = <M>(
  h: Html.H<M>,
  menu: SettingsMenu,
  actions: SettingsMenuActions<M>,
) =>
  h.aside
    .class(menu.panelOpen ? 'sidebar sidebar-open settings-menu' : 'sidebar settings-menu')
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
      settingsSearch(h, menu.search, searchSettings(menu.search, menu), actions),
      menu.search.trim() === '' && areaList(h, menu, actions.picked),
    )
