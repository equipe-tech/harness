import { Schema } from 'effect'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'
import { makeRadioGroup } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { namedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'

import type { WallpaperOperation } from '../background-image.ts'
import type { Preferences } from '../preferences.ts'
import { Accent, swatches } from '../theme-accent.ts'
import { selectedTheme } from '../theme-library.ts'
import { nativeGlass, opacityRange } from '../window-appearance.ts'
import { rangeRow } from './RangeRow.ts'
import { themeChip } from './ThemePicker.ts'

const Accents = makeRadioGroup({ value: Accent })
const items = Accent.literals.map((value) => ({ value }))
const isFile = Schema.is(Schema.instanceOf(File))
const action = buttonClass({ variant: 'secondary', size: 'xs' })

const rowText = <M>(h: Html.H<M>, title: string, detail: string) =>
  h.div
    .class('settings-row-text')
    .children(
      h.span.class('settings-row-title').children(title),
      h.span.class('settings-row-detail').children(detail),
    )

export const customRows = <M>(
  h: Html.H<M>,
  { colors, theme }: Preferences,
  imported: M,
  remove: (name: string) => M,
) => [
  h.div.class('settings-row').children(
    rowText(h, 'Custom themes', 'Import a theme file, or start from one on GitHub'),
    h.div.class('settings-row-control').children(
      h.a
        .class(action)
        .attrs({
          href: 'https://github.com/mingo023/zoes/tree/main/packages/desktop/themes',
          target: '_blank',
          rel: 'noopener noreferrer',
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
    rowText(h, 'Accent color', 'Send, buttons, switches and text selection'),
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

const chooserText = (image: Blob | null) => {
  const label = image === null ? 'Choose background' : 'Change background'
  const filename = isFile(image) && image.name ? image.name : undefined
  const description = filename ? 'background-filename' : undefined
  const caption = image === null ? 'Choose…' : (filename ?? 'Change…')

  return { label, description, caption, title: filename ?? label }
}

const imageRow = <M>(
  h: Html.H<M>,
  image: Blob | null,
  operation: typeof WallpaperOperation.Type,
  chosen: (files: ReadonlyArray<File>) => M,
  remove: M,
) => {
  const { label, description, caption, title } = chooserText(image)

  return h.div.class('settings-row').children(
    rowText(h, 'Background image', 'Shown behind New chat'),
    h.div.class('settings-row-control background-actions').children(
      operation !== 'Idle' &&
        h.span
          .class('settings-row-detail')
          .attr('role', 'status')
          .children(operation + '…'),
      h.label
        .class(action)
        .attr('title', title)
        .children(
          h.span.class('truncate').attr('id', description).children(caption),
          h.input
            .class('visually-hidden')
            .attrs({
              type: 'file',
              accept: 'image/png,image/jpeg,image/webp,image/gif',
              'aria-label': label,
              'aria-describedby': description,
            })
            .disabled(operation === 'Removing')
            .value('')
            .on('change', ({ files }) => chosen(files)),
        ),
      image !== null &&
        h.button
          .class(action)
          .attrs({ type: 'button', 'aria-label': 'Remove background' })
          .disabled(operation !== 'Idle')
          .on('click', remove)
          .children('Remove'),
    ),
  )
}

type Controls<M> = {
  readonly preferences: Preferences
  readonly image: Blob | null
  readonly operation: typeof WallpaperOperation.Type
  readonly failure: string | null
  readonly dark: boolean
  readonly chosen: (files: ReadonlyArray<File>) => M
  readonly remove: M
  readonly accent: (value: Accent) => M
  readonly opacity: (value: number) => M
  readonly motion: View.Input<M>
  readonly switchToDark: M
}

export const themeControls = <M>(h: Html.H<M>, controls: Controls<M>) => {
  const { preferences, dark, image, operation, failure } = controls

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
    imageRow(h, image, operation, controls.chosen, controls.remove),
    failure !== null &&
      h.p.class('settings-row settings-row-error').attr('role', 'alert').children(failure),
    h.div
      .class('settings-row')
      .children(
        rowText(h, 'Reduce motion', 'System follows your accessibility settings'),
        controls.motion,
      ),
  ]
}
