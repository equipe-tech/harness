import { Effect, Schema } from 'effect'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html, HtmlFiles, HtmlSubscription } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { confirmButton } from '#components/ConfirmDialog'
import { dialogFrame } from '#components/DialogFrame'
import { icon } from '#components/Icon'

import { WallpaperOperation } from '../background-image.ts'
import { Preferences } from '../preferences.ts'
import { Accent } from '../theme-accent.ts'
import { builtInThemes, ColorMode, ColorTheme } from '../theme-colors.ts'
import { serializeThemeFile } from '../theme-file.ts'
import {
  availableName,
  contrastRange,
  defaultThemes,
  fixedTheme,
  removeTheme,
  saveTheme,
  selectedTheme,
  systemThemes,
} from '../theme-library.ts'
import type { ThemeLibrary } from '../theme-library.ts'
import { ReduceMotion, systemDark, WindowOpacity } from '../window-appearance.ts'
import { rangeRow } from './RangeRow.ts'
import { segments } from './Segments.ts'
import { ThemeEditor } from './ThemeEditor.ts'
import { ThemeImport } from './ThemeImport.ts'
import { themeActions, themePicker, ThemePopup } from './ThemePicker.ts'
import type { ThemeAction } from './ThemePicker.ts'
import { customRows, themeControls } from './ThemeSection.ts'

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
  Edit: {
    mode: ColorMode,
    seed: ColorTheme,
    original: Schema.NullOr(Schema.String),
    replacing: Schema.Boolean,
  },
  Remove: { name: Schema.String },
})

type Panel = typeof Panel.Type

const Files = Schema.Array(Schema.instanceOf(File))

const ThemeGalleryMessage = UiSchema.TaggedEnum({
  ChangedPopup: { popup: ThemePopup, open: Schema.Boolean },
  PickedPalette: { mode: ColorMode, name: Schema.String, fixed: Schema.Boolean },
  PickedSystem: {},
  ChangedScheme: { dark: Schema.Boolean },
  PickedAccent: { accent: Accent },
  MovedOpacity: { windowOpacity: WindowOpacity },
  PickedMotion: { reduceMotion: ReduceMotion },
  ChoseImage: { files: Files },
  ClickedRemoveImage: {},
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
  RequestedPreferences: { preferences: Preferences },
  ChoseImage: { files: Files },
  RequestedRemoval: {},
})

type H = Html.H<typeof ThemeGalleryMessage.Type>

const motionSwitch = segments(
  ReduceMotion,
  'Reduce motion',
  (reduceMotion): typeof ThemeGalleryMessage.Type =>
    ThemeGalleryMessage.PickedMotion({ reduceMotion }),
)

const changed = (preferences: Preferences, patch: Partial<Preferences>) =>
  ThemeGalleryEvents.RequestedPreferences({ preferences: { ...preferences, ...patch } })

const activeMode = (preferences: Preferences, systemDark: boolean): ColorMode =>
  preferences.theme === 'Dark' || (preferences.theme === 'System' && systemDark) ? 'dark' : 'light'

const choose = (preferences: Preferences, mode: ColorMode, name: string, fixed: boolean) =>
  changed(
    preferences,
    fixed
      ? {
          theme: mode === 'light' ? 'Light' : 'Dark',
          colors: fixedTheme(preferences.colors, mode, name),
        }
      : { colors: { ...preferences.colors, [mode]: name } },
  )

const actionsMenu = (
  h: H,
  mode: ColorMode,
  library: ThemeLibrary,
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

  return themeActions<typeof ThemeGalleryMessage.Type>(h, {
    mode,
    selected,
    popup,
    changed: (popup, open) => ThemeGalleryMessage.ChangedPopup({ popup, open }),
    actions,
  })
}

const close = ThemeGalleryMessage.ClosedPanel()

const panelTitle = (panel: Panel) => {
  switch (panel._tag) {
    case 'Edit':
      if (panel.replacing) {
        return `Replace “${panel.original}”?`
      }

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
                `“${panel.name}” will be deleted from this browser. Modes that use it switch to Harness.`,
              ),
          ),
        h.div.class('dialog-footer').children(
          h.div.class('dialog-actions').children(
            h.button
              .class(buttonClass({ variant: 'ghost' }))
              .attr('type', 'button')
              .on('click', close)
              .children('Cancel'),
            confirmButton(h, {
              label: 'Delete theme',
              confirmed: ThemeGalleryMessage.ConfirmedRemoval(),
              destructive: true,
            }),
          ),
        ),
      )
  }
}

const themeDialog = (h: H, panel: Panel | null, themes: ReadonlyArray<ColorTheme>) =>
  dialogFrame(h, {
    key: 'theme-dialog',
    open: panel !== null,
    closed: close,
    popup: (dialog) =>
      dialog
        .popup(h.div.class('dialog theme-dialog'))
        .children(
          h.div
            .class('dialog-header')
            .children(
              dialog.title(h.h2.class('dialog-title')).children(panel && panelTitle(panel)),
            ),
          panel && panelBody(h, panel, themes),
        ),
  })

export const ThemeGallery = Html.component({
  name: 'ThemeGallery',
  props: Schema.Struct({
    preferences: Preferences,
    image: Schema.NullOr(Schema.instanceOf(Blob)),
    operation: WallpaperOperation,
    failure: Schema.NullOr(Schema.String),
  }),
  model: Schema.Struct({
    dark: Schema.Boolean,
    popup: Schema.NullOr(ThemePopup),
    panel: Schema.NullOr(Panel),
  }),
  message: ThemeGalleryMessage,
  events: ThemeGalleryEvents,
  restore: false,
}).make({
  init: () => ({ dark: false, popup: null, panel: null }),
  subscriptions: () => [
    HtmlSubscription.onMediaQuery(systemDark, (dark) =>
      ThemeGalleryMessage.ChangedScheme({ dark }),
    ),
  ],
  update: {
    ChangedPopup: ($, { popup, open }) =>
      open || $.model.popup === popup ? $.evolve({ popup: open ? popup : null }) : $.model,
    ChangedScheme: ($, { dark }) => $.evolve({ dark }),
    PickedSystem: ($) =>
      $.evolve({ popup: null }).emit(
        changed($.props.preferences, {
          theme: 'System',
          colors: systemThemes($.props.preferences.colors),
        }),
      ),
    PickedPalette: ($, { mode, name, fixed }) =>
      $.evolve({ popup: null }).emit(choose($.props.preferences, mode, name, fixed)),
    PickedAccent: ($, { accent }) => $.emit(changed($.props.preferences, { accent })),
    MovedOpacity: ($, { windowOpacity }) =>
      activeMode($.props.preferences, $.model.dark) === 'dark'
        ? $.emit(changed($.props.preferences, { windowOpacity }))
        : $.model,
    PickedMotion: ($, { reduceMotion }) => $.emit(changed($.props.preferences, { reduceMotion })),
    ChoseImage: ($, { files }) => $.emit(ThemeGalleryEvents.ChoseImage({ files })),
    ClickedRemoveImage: ($) => $.emit(ThemeGalleryEvents.RequestedRemoval()),
    ChangedContrast: ($, { contrast }) =>
      $.emit(changed($.props.preferences, { colors: { ...$.props.preferences.colors, contrast } })),
    ClickedReset: ($) =>
      $.emit(
        changed($.props.preferences, {
          colors: { ...defaultThemes, custom: $.props.preferences.colors.custom },
          accent: 'Theme',
        }),
      ),
    ClickedImport: ($, { mode }) => $.evolve({ popup: null, panel: Panel.Import({ mode }) }),
    ReviewedImport: ($, { theme, singleMode }) => {
      const { panel } = $.model

      if (panel?._tag !== 'Import') {
        return $.model
      }

      const { colors } = $.props.preferences

      const original =
        theme.appearance &&
        colors.custom.find(
          (entry) =>
            entry.appearance === theme.appearance &&
            entry.name.toLowerCase() === theme.name.toLowerCase(),
        )

      return $.evolve({
        panel: Panel.Edit({
          mode: singleMode ?? panel.mode,
          original: original?.name ?? null,
          replacing: original !== undefined,
          seed: original ? theme : { ...theme, name: availableName(colors, theme.name) },
        }),
      })
    },
    OpenedEditor: ($, { mode, duplicate }) => {
      const { colors } = $.props.preferences
      const theme = selectedTheme(colors, mode)
      const edit = !duplicate && colors.custom.includes(theme)

      return $.evolve({
        popup: null,
        panel: Panel.Edit({
          mode,
          replacing: false,
          original: edit ? theme.name : null,
          seed: edit ? theme : { ...theme, name: availableName(colors, theme.name) },
        }),
      })
    },
    SavedTheme: ($, { theme }) => {
      const { panel } = $.model

      if (panel?._tag !== 'Edit') {
        return $.model
      }

      const { preferences } = $.props

      const library =
        preferences.theme === 'System'
          ? preferences.colors
          : fixedTheme(preferences.colors, panel.mode, theme.name)

      const colors = saveTheme(library, panel.mode, panel.original, theme)

      const selected =
        preferences.theme === 'System' ? 'System' : panel.mode === 'dark' ? 'Dark' : 'Light'

      return $.evolve({ panel: null }).emit(changed(preferences, { colors, theme: selected }))
    },
    ClickedExport: ($, { mode }) =>
      $.evolve({ popup: null }).run(
        ExportTheme.make({ theme: selectedTheme($.props.preferences.colors, mode) }),
      ),
    ClickedRemove: ($, { name }) => $.evolve({ popup: null, panel: Panel.Remove({ name }) }),
    ConfirmedRemoval: ($) => {
      const { panel } = $.model

      return panel?._tag !== 'Remove'
        ? $.model
        : $.evolve({ panel: null }).emit(
            changed($.props.preferences, {
              colors: removeTheme($.props.preferences.colors, panel.name),
            }),
          )
    },
    ClosedPanel: ($) => $.evolve({ panel: null }),
  },
  view: (h, model) => {
    const { preferences, image, operation, failure } = h.props
    const { theme, colors } = preferences
    const themes = [...builtInThemes, ...colors.custom]
    const mode = activeMode(preferences, model.dark)
    const night = selectedTheme(systemThemes(colors), 'dark')

    return h.div.class('theme-sections').children(
      h.section
        .class('settings-section')
        .attr('aria-labelledby', 'settings-theme')
        .children(
          h.h2.class('settings-section-title').attr('id', 'settings-theme').children('Theme'),
          h.div.class('settings-rows theme-settings').children(
            ...themePicker<typeof ThemeGalleryMessage.Type>(h, {
              colors,
              theme,
              popup: model.popup,
              changed: (popup, open) => ThemeGalleryMessage.ChangedPopup({ popup, open }),
              picked: (mode, name, fixed) =>
                ThemeGalleryMessage.PickedPalette({ mode, name, fixed }),
              system: ThemeGalleryMessage.PickedSystem(),
            }),
            ...customRows(h, preferences, ThemeGalleryMessage.ClickedImport({ mode }), (name) =>
              ThemeGalleryMessage.ClickedRemove({ name }),
            ),
            ...themeControls(h, {
              preferences,
              image,
              operation,
              failure,
              dark: mode === 'dark',
              chosen: (files) => ThemeGalleryMessage.ChoseImage({ files }),
              remove: ThemeGalleryMessage.ClickedRemoveImage(),
              accent: (accent) => ThemeGalleryMessage.PickedAccent({ accent }),
              opacity: (windowOpacity) => ThemeGalleryMessage.MovedOpacity({ windowOpacity }),
              motion: motionSwitch(h, preferences.reduceMotion),
              switchToDark: ThemeGalleryMessage.PickedPalette({
                mode: 'dark',
                name: night.name,
                fixed: true,
              }),
            }),
          ),
        ),
      h.section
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
          h.div.class('settings-rows').children(
            h.div
              .class('settings-row theme-tools')
              .children(
                h.span.class('settings-row-title').children('Edit and export'),
                h.div
                  .class('settings-row-control')
                  .children(
                    theme !== 'Dark' && actionsMenu(h, 'light', colors, model.popup),
                    theme !== 'Light' && actionsMenu(h, 'dark', colors, model.popup),
                  ),
              ),
            rangeRow(h, 'theme-contrast', contrastRange, colors.contrast, (contrast) =>
              ThemeGalleryMessage.ChangedContrast({ contrast }),
            ),
          ),
        ),
      themeDialog(h, model.panel, themes),
    )
  },
})
