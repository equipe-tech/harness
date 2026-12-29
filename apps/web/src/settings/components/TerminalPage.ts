import { Schema, Struct } from 'effect'
import { UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { makeSelect } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { inputClass } from '#components/Input'

import {
  defaultTerminal,
  TerminalCursor,
  terminalFontLimit,
  TerminalPreferences,
  terminalRanges,
  TerminalTheme,
} from '../terminal-preferences.ts'
import { rangeRow } from './RangeRow.ts'
import { segments } from './Segments.ts'
import { settingsSelectRow } from './SettingsSelect.ts'
import { switchRow } from './SwitchRow.ts'
import { TerminalSample } from './TerminalSample.ts'

const ThemeSelect = makeSelect({ value: TerminalTheme })

const themes = TerminalTheme.literals.map((value) => ({
  value,
  label: value === 'Harness' ? 'Same as Harness' : value,
}))

const RangeKey = Schema.Literals(Struct.keys(terminalRanges))

const TerminalPageEvents = UiSchema.TaggedEnum({
  RequestedTerminal: { terminal: TerminalPreferences },
})

const TerminalPageMessage = UiSchema.TaggedEnum({
  ChangedThemeMenu: { open: Schema.Boolean },
  PickedTheme: { theme: TerminalTheme },
  EditedFont: { font: Schema.String },
  MovedRange: { key: RangeKey, value: Schema.Number },
  PickedCursor: { cursor: TerminalCursor },
  ToggledBlink: { cursorBlink: Schema.Boolean },
  ClickedReset: {},
})

type TerminalPageMessage = typeof TerminalPageMessage.Type

const cursors = segments(TerminalCursor, 'Cursor', (cursor): TerminalPageMessage =>
  TerminalPageMessage.PickedCursor({ cursor }),
)

const withTerminal = (terminal: TerminalPreferences, change: Partial<TerminalPreferences>) =>
  TerminalPageEvents.RequestedTerminal({ terminal: { ...terminal, ...change } })

export const TerminalPage = Html.component({
  name: 'TerminalPage',
  props: Schema.Struct({ terminal: TerminalPreferences }),
  model: Schema.Struct({ themeMenu: Schema.Boolean }),
  message: TerminalPageMessage,
  events: TerminalPageEvents,
}).make({
  init: () => ({ themeMenu: false }),
  update: {
    ChangedThemeMenu: ($, { open }) => $.evolve({ themeMenu: open }),
    PickedTheme: ($, { theme }) =>
      $.evolve({ themeMenu: false }).emit(withTerminal($.props.terminal, { theme })),
    EditedFont: ($, { font }) => $.emit(withTerminal($.props.terminal, { font })),
    MovedRange: ($, { key, value }) => $.emit(withTerminal($.props.terminal, { [key]: value })),
    PickedCursor: ($, { cursor }) => $.emit(withTerminal($.props.terminal, { cursor })),
    ToggledBlink: ($, { cursorBlink }) => $.emit(withTerminal($.props.terminal, { cursorBlink })),
    ClickedReset: ($) => $.emit(withTerminal($.props.terminal, defaultTerminal)),
  },
  view: (h, { themeMenu }) => {
    const { terminal } = h.props

    const range = (key: typeof RangeKey.Type) =>
      rangeRow(h, `terminal-${key}`, terminalRanges[key], terminal[key], (value) =>
        TerminalPageMessage.MovedRange({ key, value }),
      )

    return h.div.class('settings-page').children(
      h.h1.class('settings-title').children('Terminal'),
      TerminalSample(h, { props: { look: terminal } }),
      h.div.class('settings-rows').children(
        settingsSelectRow(h, 'Theme', ThemeSelect, {
          key: 'terminal-theme',
          open: themeMenu,
          value: terminal.theme,
          items: themes,
          picked: (theme) => TerminalPageMessage.PickedTheme({ theme }),
          changedOpen: (open) => TerminalPageMessage.ChangedThemeMenu({ open }),
        }),
        h.div.class('settings-row').children(
          h.div
            .class('settings-row-text')
            .children(
              h.label.class('settings-row-title').attr('for', 'terminal-font').children('Font'),
              h.span
                .class('settings-row-detail')
                .attr('id', 'terminal-font-detail')
                .children('Name of a monospaced font installed on this device.'),
            ),
          h.input
            .class(inputClass({ size: 'sm' }), 'terminal-font')
            .attrs({
              id: 'terminal-font',
              type: 'text',
              'aria-describedby': 'terminal-font-detail',
              placeholder: 'Geist Mono',
              maxlength: `${terminalFontLimit}`,
              autocomplete: 'off',
              spellcheck: 'false',
            })
            .value(terminal.font)
            .on('input', ({ value }) => TerminalPageMessage.EditedFont({ font: value })),
        ),
        range('fontSize'),
        range('lineHeight'),
        h.div
          .class('settings-row')
          .children(
            h.span.class('settings-row-title').attr('id', 'terminal-cursor').children('Cursor'),
            cursors(h, terminal.cursor),
          ),
        switchRow(h, {
          id: 'terminal-cursor-blink',
          title: 'Blinking cursor',
          detail: 'Stays still when motion is reduced.',
          checked: terminal.cursorBlink,
          toggled: (cursorBlink) => TerminalPageMessage.ToggledBlink({ cursorBlink }),
        }),
        range('scrollback'),
        h.div.class('settings-row settings-row-end').children(
          h.button
            .class(buttonClass({ variant: 'ghost', size: 'sm' }))
            .attr('type', 'button')
            .on('click', TerminalPageMessage.ClickedReset())
            .children('Reset to defaults'),
        ),
      ),
    )
  },
})
