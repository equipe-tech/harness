import { Schema, String as Str } from 'effect'
import type { Html } from 'effect/ui/html'
import { makeSelect } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'

import { choiceMenu } from '../../workspace/components/ChoiceMenu.ts'
import { ColorMode } from '../theme-colors.ts'
import type { ColorTheme, Palette } from '../theme-colors.ts'
import { settingsSelect } from './SettingsSelect.ts'

const Palettes = makeSelect({ value: Schema.String })

const thumbnail = <M>(h: Html.H<M>, colors: Palette) =>
  h.svg
    .class('theme-thumbnail')
    .attrs({ viewBox: '0 0 64 40', 'aria-hidden': 'true' })
    .children(
      h.rect.attrs({ width: '64', height: '40', fill: colors.sidebar }),
      h.rect.attrs({ x: '17', y: '2', width: '45', height: '36', rx: '3', fill: colors.canvas }),
      h.path.attrs({
        d: 'M4 7h8M4 18h8M4 22h6',
        stroke: colors.sidebarMuted,
        'stroke-width': '1.6',
        'stroke-linecap': 'round',
      }),
      h.rect.attrs({
        x: '2',
        y: '10',
        width: '13',
        height: '5',
        rx: '2',
        fill: colors.sidebarSelection,
      }),
      h.path.attrs({
        d: 'M4 12.5h7',
        stroke: colors.accent,
        'stroke-width': '2',
        'stroke-linecap': 'round',
      }),
      h.rect.attrs({
        x: '36',
        y: '6',
        width: '21',
        height: '7',
        rx: '3',
        fill: colors.messageSurface,
      }),
      h.path.attrs({
        d: 'M40 9.5h13',
        stroke: colors.messageForeground,
        opacity: '0.6',
        'stroke-linecap': 'round',
      }),
      h.path.attrs({
        d: 'M23 18h25M23 22h17',
        stroke: colors.textMuted,
        'stroke-width': '1.8',
        'stroke-linecap': 'round',
      }),
      h.rect.attrs({ x: '21', y: '27', width: '37', height: '8', rx: '4', fill: colors.input }),
      h.rect.attrs({ x: '50', y: '28', width: '6', height: '6', rx: '3', fill: colors.accent }),
    )

export const ThemePopup = Schema.Struct({
  mode: ColorMode,
  kind: Schema.Literals(['Palette', 'Actions']),
})

const actionIcons = {
  Edit: 'pen',
  Customize: 'sliders',
  Duplicate: 'copy',
  Import: 'importFile',
  Export: 'exportFile',
  'Delete theme': 'trash',
} as const satisfies Record<string, IconName>

export type ThemeAction<M> = { readonly label: keyof typeof actionIcons; readonly message: M }

type Picker<M> = {
  readonly mode: ColorMode
  readonly selected: ColorTheme
  readonly themes: ReadonlyArray<ColorTheme>
  readonly popup: typeof ThemePopup.Type | null
  readonly changed: (popup: typeof ThemePopup.Type, open: boolean) => M
  readonly picked: (name: string) => M
  readonly actions: ReadonlyArray<ThemeAction<M>>
}

const themeActions = <M>(h: Html.H<M>, { mode, selected, popup, changed, actions }: Picker<M>) =>
  choiceMenu(h, {
    key: `${mode}-theme-actions`,
    id: `${mode}-theme-actions`,
    open: popup?.mode === mode && popup.kind === 'Actions',
    label: `Options for ${mode} theme: ${selected.name}`,
    look: buttonClass({ variant: 'ghost', iconOnly: true }),
    wrapperClass: 'theme-actions',
    menuClass: 'theme-actions-menu',
    sideOffset: 6,
    content: icon(h, 'more'),
    choices: actions.map(({ label, message }) => ({
      value: label,
      label,
      icon: actionIcons[label],
      message,
      danger: label === 'Delete theme',
    })),
    changed: (open) => changed({ mode, kind: 'Actions' }, open),
  })

export const themePicker = <M>(h: Html.H<M>, options: Picker<M>) => {
  const { mode, selected, themes, popup, picked, changed } = options
  const id = `${mode}-theme`
  const palettes = new Map(themes.map((theme) => [theme.name, theme[mode]]))

  return h.div
    .key(id)
    .class('settings-row theme-picker')
    .children(
      h.span
        .class('settings-row-title')
        .attr('id', id)
        .children(`${Str.capitalize(mode)} theme`),
      h.div.class('settings-row-control').children(
        settingsSelect(h, Palettes, {
          key: id,
          labelledBy: id,
          value: selected.name,
          items: themes.map(({ name }) => ({ value: name, label: name })),
          open: popup?.mode === mode && popup.kind === 'Palette',
          picked,
          changedOpen: (open) => changed({ mode, kind: 'Palette' }, open),
          preview: (name) => thumbnail(h, palettes.get(name) ?? selected[mode]),
        }),
        themeActions(h, options),
      ),
    )
}
