import { Effect, Schema } from 'effect'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html, HtmlFiles } from 'effect/ui/html'
import { Dialog } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { Theme } from '../preferences.ts'
import { builtInThemes, ColorMode, ColorTheme } from '../theme-colors.ts'
import { serializeThemeFile } from '../theme-file.ts'
import {
  availableName,
  contrastRange,
  defaultThemes,
  removeTheme,
  saveTheme,
  selectedTheme,
  ThemeLibrary,
} from '../theme-library.ts'
import { rangeRow } from './RangeRow.ts'
import { ThemeEditor } from './ThemeEditor.ts'
import { ThemeImport } from './ThemeImport.ts'
import { themePicker, ThemePopup } from './ThemePicker.ts'
import type { ThemeAction } from './ThemePicker.ts'

const ExportTheme = Command.make(
  'settings/ExportTheme',
  { args: { theme: ColorTheme } },
  ({ theme }) =>
    HtmlFiles.download(
      new File([serializeThemeFile(theme)], `${theme.name}.json`, { type: 'application/json' }),
    ).pipe(Effect.as(Component.noop)),
)

const Panel = UiSchema.TaggedEnum({
  Import: { mode: ColorMode },
  Edit: { mode: ColorMode, seed: ColorTheme, original: Schema.NullOr(Schema.String) },
  Remove: { name: Schema.String },
})

type Panel = typeof Panel.Type

const ThemeGalleryMessage = UiSchema.TaggedEnum({
  ChangedPopup: { popup: ThemePopup, open: Schema.Boolean },
  PickedPalette: { mode: ColorMode, name: Schema.String },
  ChangedContrast: { contrast: Schema.Number },
  ClickedReset: {},
  ClickedImport: { mode: ColorMode },
  ReviewedImport: { theme: ColorTheme, singleMode: Schema.NullOr(ColorMode) },
  OpenedEditor: { mode: ColorMode, duplicate: Schema.Boolean },
  SavedTheme: { theme: ColorTheme },
  ClickedExport: { mode: ColorMode },
  ClickedRemove: { name: Schema.String },
  ConfirmedRemoval: {},
  ClosedPanel: {},
})

const ThemeGalleryEvents = UiSchema.TaggedEnum({
  RequestedColors: { colors: ThemeLibrary },
})

type H = Html.H<typeof ThemeGalleryMessage.Type>

const changed = (colors: ThemeLibrary) => ThemeGalleryEvents.RequestedColors({ colors })

const picker = (
  h: H,
  mode: ColorMode,
  library: ThemeLibrary,
  themes: ReadonlyArray<ColorTheme>,
  popup: typeof ThemePopup.Type | null,
) => {
  const selected = selectedTheme(library, mode)
  const custom = library.custom.includes(selected)

  const actions: Array<ThemeAction<typeof ThemeGalleryMessage.Type>> = [
    {
      label: custom ? 'Edit' : 'Customize',
      message: ThemeGalleryMessage.OpenedEditor({ mode, duplicate: !custom }),
    },
  ]

  if (custom) {
    actions.push({
      label: 'Duplicate',
      message: ThemeGalleryMessage.OpenedEditor({ mode, duplicate: true }),
    })
  }

  actions.push(
    { label: 'Import', message: ThemeGalleryMessage.ClickedImport({ mode }) },
    { label: 'Export', message: ThemeGalleryMessage.ClickedExport({ mode }) },
  )

  if (custom) {
    actions.push({
      label: 'Delete theme',
      message: ThemeGalleryMessage.ClickedRemove({ name: selected.name }),
    })
  }

  return themePicker<typeof ThemeGalleryMessage.Type>(h, {
    mode,
    themes,
    selected,
    popup,
    changed: (popup, open) => ThemeGalleryMessage.ChangedPopup({ popup, open }),
    picked: (name) => ThemeGalleryMessage.PickedPalette({ mode, name }),
    actions,
  })
}

const close = ThemeGalleryMessage.ClosedPanel()

const panelTitle = (panel: Panel) => {
  switch (panel._tag) {
    case 'Edit':
      return panel.original === null ? `Create theme for ${panel.mode} mode` : 'Edit theme'
    case 'Import':
      return 'Import theme'
    case 'Remove':
      return 'Delete theme?'
  }
}

const panelBody = (h: H, panel: Panel, themes: ReadonlyArray<ColorTheme>) => {
  switch (panel._tag) {
    case 'Import':
      return ThemeImport(h, {
        props: {},
        onEmit: {
          Reviewed: ({ theme, singleMode }) =>
            ThemeGalleryMessage.ReviewedImport({ theme, singleMode }),
          Cancelled: () => close,
        },
      })
    case 'Edit':
      return ThemeEditor(h, {
        props: {
          seed: panel.seed,
          mode: panel.mode,
          taken: themes.flatMap(({ name }) => (name === panel.original ? [] : [name])),
        },
        onEmit: {
          Saved: ({ theme }) => ThemeGalleryMessage.SavedTheme({ theme }),
          Cancelled: () => close,
        },
      })
    case 'Remove':
      return h.div.children(
        h.div
          .class('dialog-body')
          .children(
            h.p
              .class('dialog-description')
              .children(
                `Delete “${panel.name}” from this browser? Any mode using it will switch to Harness.`,
              ),
          ),
        h.div.class('dialog-footer').children(
          h.button
            .class(buttonClass({ variant: 'ghost' }))
            .attr('type', 'button')
            .on('click', close)
            .children('Cancel'),
          h.button
            .class(buttonClass({ variant: 'destructive' }))
            .attr('type', 'button')
            .on('click', ThemeGalleryMessage.ConfirmedRemoval())
            .children('Delete theme'),
        ),
      )
  }
}

const themeDialog = (h: H, panel: Panel | null, themes: ReadonlyArray<ColorTheme>) =>
  Dialog(h, {
    key: 'theme-dialog',
    props: { open: panel !== null },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => close,
      Settled: () => undefined,
    },
    view: (dialog) =>
      h.div
        .class('dialog-host')
        .children(
          dialog
            .portal(h.div)
            ?.children(
              dialog.backdrop(h.div.class('dialog-backdrop')),
              dialog
                .viewport(h.div.class('dialog-viewport'))
                .children(
                  dialog
                    .popup(h.div.class('dialog theme-dialog'))
                    .children(
                      h.div
                        .class('dialog-header')
                        .children(
                          dialog
                            .title(h.h2.class('dialog-title'))
                            .children(panel && panelTitle(panel)),
                        ),
                      panel && panelBody(h, panel, themes),
                    ),
                ),
            ),
        ),
  })

export const ThemeGallery = Html.component({
  name: 'ThemeGallery',
  props: Schema.Struct({ theme: Theme, colors: ThemeLibrary }),
  model: Schema.Struct({ popup: Schema.NullOr(ThemePopup), panel: Schema.NullOr(Panel) }),
  message: ThemeGalleryMessage,
  events: ThemeGalleryEvents,
  restore: false,
}).make({
  init: () => ({ popup: null, panel: null }),
  update: {
    ChangedPopup: ($, { popup, open }) => {
      const current = $.model.popup

      if (open) {
        return $.evolve({ popup })
      }

      return current?.mode === popup.mode && current.kind === popup.kind
        ? $.evolve({ popup: null })
        : $.model
    },
    PickedPalette: ($, { mode, name }) =>
      $.evolve({ popup: null }).emit(changed({ ...$.props.colors, [mode]: name })),
    ChangedContrast: ($, { contrast }) => $.emit(changed({ ...$.props.colors, contrast })),
    ClickedReset: ($) => $.emit(changed({ ...defaultThemes, custom: $.props.colors.custom })),
    ClickedImport: ($, { mode }) => $.evolve({ popup: null, panel: Panel.Import({ mode }) }),
    ReviewedImport: ($, { theme, singleMode }) => {
      const { panel } = $.model

      return panel?._tag !== 'Import'
        ? $.model
        : $.evolve({
            panel: Panel.Edit({
              mode: singleMode ?? panel.mode,
              original: null,
              seed: { ...theme, name: availableName($.props.colors, theme.name) },
            }),
          })
    },
    OpenedEditor: ($, { mode, duplicate }) => {
      const { colors } = $.props
      const theme = selectedTheme(colors, mode)
      const edit = !duplicate && colors.custom.includes(theme)

      return $.evolve({
        popup: null,
        panel: Panel.Edit({
          mode,
          original: edit ? theme.name : null,
          seed: edit ? theme : { ...theme, name: availableName(colors, theme.name) },
        }),
      })
    },
    SavedTheme: ($, { theme }) => {
      const { panel } = $.model

      return panel?._tag !== 'Edit'
        ? $.model
        : $.evolve({ panel: null }).emit(
            changed(saveTheme($.props.colors, panel.mode, panel.original, theme)),
          )
    },
    ClickedExport: ($, { mode }) =>
      $.evolve({ popup: null }).run(
        ExportTheme.make({ theme: selectedTheme($.props.colors, mode) }),
      ),
    ClickedRemove: ($, { name }) => $.evolve({ popup: null, panel: Panel.Remove({ name }) }),
    ConfirmedRemoval: ($) => {
      const { panel } = $.model

      return panel?._tag !== 'Remove'
        ? $.model
        : $.evolve({ panel: null }).emit(changed(removeTheme($.props.colors, panel.name)))
    },
    ClosedPanel: ($) => $.evolve({ panel: null }),
  },
  view: (h, model) => {
    const { colors, theme } = h.props
    const themes = [...builtInThemes, ...colors.custom]

    return h.section
      .class('settings-section')
      .attr('aria-labelledby', 'theme-colors')
      .children(
        h.div.class('settings-section-header').children(
          h.h2.class('settings-section-title').attr('id', 'theme-colors').children('Colors'),
          h.button
            .class(buttonClass({ variant: 'ghost', size: 'xs' }))
            .attr('type', 'button')
            .on('click', ThemeGalleryMessage.ClickedReset())
            .children(icon(h, 'retry'), 'Reset colors'),
        ),
        h.div.class('settings-rows theme-settings').children(
          theme !== 'Dark' && picker(h, 'light', colors, themes, model.popup),
          theme !== 'Light' && picker(h, 'dark', colors, themes, model.popup),
          rangeRow(h, 'theme-contrast', contrastRange, colors.contrast, (contrast) =>
            ThemeGalleryMessage.ChangedContrast({ contrast }),
          ),
        ),
        themeDialog(h, model.panel, themes),
      )
  },
})
