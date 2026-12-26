import { Schema, String as Str } from 'effect'
import type { Html } from 'effect/ui/html'
import { makeSelect } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'
import { styleVariables } from '#components/StyleVariables'

import { choiceMenu } from '../../workspace/components/ChoiceMenu.ts'
import type { Theme } from '../preferences.ts'
import { builtInThemes, ColorMode } from '../theme-colors.ts'
import type { ColorTheme, Palette } from '../theme-colors.ts'
import { selectedTheme, systemThemes } from '../theme-library.ts'
import type { ThemeLibrary } from '../theme-library.ts'
import { settingsSelectRow } from './SettingsSelect.ts'

const Palettes = makeSelect({ value: Schema.String })
const Chip = styleVariables('ThemeChip')

export const themeChip = <M>(h: Html.H<M>, colors: Palette) =>
  h.span
    .class('theme-chip')
    .attr('aria-hidden', 'true')
    .onMount(
      Chip({
        variables: {
          '--chip-fill': colors.canvas,
          '--chip-text': colors.text,
          '--chip-accent': colors.accent,
        },
      }),
    )
    .children('Aa')

export const ThemePopup = Schema.Literals([
  'Theme',
  'light',
  'dark',
  'light-actions',
  'dark-actions',
])

const actionIcons = {
  Edit: 'pen',
  Customize: 'sliders',
  Duplicate: 'copy',
  Import: 'importFile',
  Export: 'exportFile',
  'Delete theme': 'trash',
} as const satisfies Record<string, IconName>

export type ThemeAction<M> = { readonly label: keyof typeof actionIcons; readonly message: M }

type Popup<M> = {
  readonly popup: typeof ThemePopup.Type | null
  readonly changed: (popup: typeof ThemePopup.Type, open: boolean) => M
}

export const themeActions = <M>(
  h: Html.H<M>,
  {
    mode,
    selected,
    popup,
    changed,
    actions,
  }: Popup<M> & {
    readonly mode: ColorMode
    readonly selected: ColorTheme
    readonly actions: ReadonlyArray<ThemeAction<M>>
  },
) =>
  choiceMenu(h, {
    key: `${mode}-theme-actions`,
    id: `${mode}-theme-actions`,
    open: popup === `${mode}-actions`,
    label: `Options for ${mode} theme: ${selected.name}`,
    look: buttonClass({ variant: 'secondary', size: 'xs' }),
    wrapperClass: 'theme-actions',
    menuClass: 'theme-actions-menu',
    sideOffset: 6,
    content: [
      themeChip(h, selected[mode]),
      h.span.class('truncate').children(selected.name),
      icon(h, 'more'),
    ],
    choices: actions.map(({ label, message }) => ({
      value: label,
      label,
      icon: actionIcons[label],
      message,
      danger: label === 'Delete theme',
    })),
    changed: (open) => changed(`${mode}-actions`, open),
  })

type Picker<M> = Popup<M> & {
  readonly theme: Theme
  readonly colors: ThemeLibrary
  readonly picked: (mode: ColorMode, name: string, fixed: boolean) => M
  readonly system: M
}

const choicesFor = (themes: ReadonlyArray<ColorTheme>, mode: ColorMode, both: boolean) =>
  themes.flatMap((theme) =>
    theme.appearance && theme.appearance !== mode
      ? []
      : [
          {
            value: mode + ':' + theme.name,
            label: both && !theme.appearance ? theme.name + ' ' + Str.capitalize(mode) : theme.name,
            name: theme.name,
            mode,
            palette: theme[mode],
          },
        ],
  )

const titles = { Theme: 'Theme', light: 'Day', dark: 'Night' }

const themeChoices = (colors: ThemeLibrary, only: ColorMode | null) => {
  const modes = only ? [only] : ColorMode.literals
  const labels = new Map<string, string>()

  const choices = modes.flatMap((mode) => {
    const entries = choicesFor(builtInThemes, mode, !only)

    if (entries[0]) {
      labels.set(entries[0].value, Str.capitalize(mode))
    }

    return entries
  })

  const custom = modes.flatMap((mode) => choicesFor(colors.custom, mode, !only))

  if (custom[0]) {
    labels.set(custom[0].value, 'Custom')
  }

  return { choices: [...choices, ...custom], labels }
}

const pickerRow = <M>(h: Html.H<M>, options: Picker<M>, only: ColorMode | null) => {
  const { theme, colors, popup, changed, picked, system } = options
  const id = only ?? 'Theme'
  const mode = only ?? (theme === 'Light' ? 'light' : 'dark')
  const { choices, labels } = themeChoices(colors, only)
  const byValue = new Map(choices.map((choice) => [choice.value, choice]))
  const items = choices.map(({ value, label }) => ({ value, label }))
  const current = selectedTheme(colors, mode)
  const pair = systemThemes(colors)
  const value = !only && theme === 'System' ? 'system' : mode + ':' + current.name
  const title = titles[id]

  return settingsSelectRow(h, title, Palettes, {
    key: 'theme-' + id,
    detail: only ? `While the system is ${only}` : 'System follows light and dark mode',
    value,
    items: only ? items : [{ value: 'system', label: 'System' }, ...items],
    groupLabel: (key) => labels.get(key),
    open: popup === id,
    changedOpen: (open) => changed(id, open),
    picked: (next) => {
      const choice = byValue.get(next)

      return choice ? picked(choice.mode, choice.name, only === null) : system
    },
    preview: (key) => {
      const choice = byValue.get(key)

      return choice
        ? themeChip(h, choice.palette)
        : h.span
            .class('theme-chip theme-chip-system')
            .attr('aria-hidden', 'true')
            .onMount(
              Chip({
                variables: {
                  '--chip-day': selectedTheme(pair, 'light').light.canvas,
                  '--chip-night': selectedTheme(pair, 'dark').dark.canvas,
                },
              }),
            )
    },
  })
}

export const themePicker = <M>(h: Html.H<M>, options: Picker<M>) => [
  pickerRow(h, options, null),
  options.theme === 'System' && pickerRow(h, options, 'light'),
  options.theme === 'System' && pickerRow(h, options, 'dark'),
]
