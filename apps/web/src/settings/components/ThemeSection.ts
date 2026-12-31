import type { Html } from 'effect/ui/html'
import { makeRadioGroup } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { namedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'

import { outbound } from '../../workspace/components/ExternalLink.ts'
import type { Preferences } from '../preferences.ts'
import { Accent, swatches } from '../theme-accent.ts'
import { selectedTheme } from '../theme-library.ts'
import { nativeGlass, opacityRange } from '../window-appearance.ts'
import { rangeRow } from './RangeRow.ts'
import { rowText } from './RowText.ts'
import { themeChip } from './ThemePicker.ts'

const Accents = makeRadioGroup({ value: Accent })
const items = Accent.literals.map((value) => ({ value }))
const action = buttonClass({ variant: 'secondary', size: 'xs' })

export const customRows = <M>(
  h: Html.H<M>,
  { colors, theme }: Preferences,
  imported: M,
  remove: (name: string) => M,
) => [
  h.div.class('settings-row').children(
    rowText(h, {
      id: 'custom-themes',
      title: 'Custom themes',
      detail: 'Import a theme file, or start from one on GitHub',
    }),
    h.div.class('settings-row-control').children(
      h.a
        .class(action)
        .attrs({
          ...outbound,
          href: 'https://github.com/mingo023/zoes/tree/main/packages/desktop/themes',
        })
        .children('Starter on GitHub', icon(h, 'outgoing')),
      h.button.class(action).attr('type', 'button').on('click', imported).children('Import'),
    ),
  ),
  ...colors.custom.map((entry) => {
    const light = theme !== 'Dark' && colors.light === entry.name
    const dark = theme !== 'Light' && colors.dark === entry.name
    const mode = entry.appearance ?? (light ? 'light' : 'dark')

    return h.div
      .class('settings-row custom-theme')
      .key('custom:' + entry.name)
      .children(
        themeChip(h, entry[mode]),
        h.span.class('settings-row-title truncate').children(entry.name),
        h.span.class('settings-row-detail').children(entry.appearance ?? 'Light & dark'),
        (light || dark) && h.span.class('badge').children('In use'),
        h.button
          .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
          .attrs({ type: 'button', 'aria-label': 'Delete ' + entry.name })
          .on('click', remove(entry.name))
          .children(icon(h, 'trash')),
      )
  }),
]

const accentRow = <M>(h: Html.H<M>, preferences: Preferences, picked: (accent: Accent) => M) => {
  const { colors, accent } = preferences

  const modeColor = (mode: 'light' | 'dark') => {
    const palette = selectedTheme(colors, mode)[mode]

    return palette.accent === palette.text ? '#71717a' : palette.accent
  }

  return h.div.class('settings-row').children(
    rowText(h, {
      id: 'accent-color',
      title: 'Accent color',
      detail: 'Send, buttons, switches and text selection',
    }),
    Accents(h, {
      props: { value: accent, items },
      onEmit: { Picked: ({ value }) => picked(value) },
      view: (group) =>
        group.root(h.div.class('accent-swatches').attr('aria-label', 'Accent color')).children(
          items.map(({ value }) => {
            const label = value === 'Theme' ? 'From theme' : value

            const fill =
              value === 'Theme'
                ? `light-dark(${modeColor('light')}, ${modeColor('dark')})`
                : swatches[value]

            return group
              .radio({
                element: h.button
                  .key(value)
                  .class('accent-swatch')
                  .attrs({ type: 'button', ...namedHint(label) }),
                value,
              })
              .children(
                h.svg
                  .attrs({ viewBox: '0 0 16 16', 'aria-hidden': 'true' })
                  .children(h.circle.attrs({ cx: '8', cy: '8', r: '8', fill })),
              )
          }),
        ),
    }),
  )
}

type Controls<M> = {
  readonly preferences: Preferences
  readonly dark: boolean
  readonly accent: (value: Accent) => M
  readonly opacity: (value: number) => M
  readonly switchToDark: M
}

export const themeControls = <M>(h: Html.H<M>, controls: Controls<M>) => {
  const { preferences, dark } = controls

  const detail = nativeGlass()
    ? 'Lower lets more of the desktop show through the glass'
    : 'Lower lets more of the background show through'

  return [
    accentRow(h, preferences, controls.accent),
    rangeRow(h, 'window-opacity', opacityRange, preferences.windowOpacity, controls.opacity, {
      disabled: !dark,
      detail: dark ? detail : 'Dark themes only',
      action:
        !dark &&
        h.button
          .class(buttonClass({ variant: 'link', size: 'xs' }))
          .attr('type', 'button')
          .on('click', controls.switchToDark)
          .children('Switch to dark'),
    }),
  ]
}
