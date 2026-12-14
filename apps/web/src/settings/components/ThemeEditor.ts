import { Schema, String as Str, Struct } from 'effect'
import { UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { makeRadioGroup } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import { inputClass } from '#components/Input'

import {
  ColorMode,
  ColorRole,
  ColorTheme,
  generatePalette,
  hasLowContrast,
  Palette,
} from '../theme-colors.ts'
import { themeConversation } from './ThemeConversation.ts'

const Editing = Schema.Literals(['simple', 'advanced'])

const Variant = Schema.Struct({
  palette: Palette,
  unfinished: Schema.Struct(Struct.Record(ColorRole.literals, Schema.optionalKey(Schema.String))),
  overrides: Schema.Struct(
    Struct.Record(ColorRole.literals, Schema.optionalKey(Palette.fields.canvas)),
  ),
})

const ThemeEditorProps = Schema.Struct({
  seed: ColorTheme,
  mode: ColorMode,
  taken: Schema.Array(Schema.String),
})

const ThemeEditorModel = Schema.Struct({
  name: Schema.String,
  mode: ColorMode,
  variants: Schema.Struct({ light: Variant, dark: Variant }),
  editing: Editing,
  search: Schema.String,
})

export const ThemeEditorMessage = UiSchema.TaggedEnum({
  EditedName: { name: Schema.String },
  PickedMode: { mode: ColorMode },
  PickedEditing: { editing: Editing },
  EditedSearch: { search: Schema.String },
  EditedColor: { mode: ColorMode, role: ColorRole, value: Schema.String },
  ClickedReset: {},
  ClickedCancel: {},
  RequestedSave: {},
})

const ThemeEditorEvents = UiSchema.TaggedEnum({
  Saved: { theme: ColorTheme },
  Cancelled: {},
})

type Model = typeof ThemeEditorModel.Type

type H = Html.H<typeof ThemeEditorMessage.Type>

const group: Record<ColorRole, string> = {
  canvas: 'Surfaces',
  surface: 'Surfaces',
  surfaceRaised: 'Surfaces',
  overlay: 'Surfaces',
  subtle: 'Surfaces',
  border: 'Surfaces',
  sidebar: 'Sidebar',
  sidebarText: 'Sidebar',
  sidebarMuted: 'Sidebar',
  sidebarHover: 'Sidebar',
  sidebarSelection: 'Sidebar',
  text: 'Text',
  textMuted: 'Text',
  textFaint: 'Text',
  input: 'Controls',
  placeholder: 'Controls',
  focus: 'Controls',
  accent: 'Controls',
  accentForeground: 'Controls',
  secondary: 'Controls',
  hover: 'Controls',
  selection: 'Controls',
  messageSurface: 'Conversation',
  messageForeground: 'Conversation',
  codeBackground: 'Conversation',
  codeForeground: 'Conversation',
  running: 'Status',
  warning: 'Status',
  success: 'Status',
  error: 'Status',
  progress: 'Status',
  merged: 'Status',
  comment: 'Syntax',
  constant: 'Syntax',
  entity: 'Syntax',
  tag: 'Syntax',
  keyword: 'Syntax',
  string: 'Syntax',
  variable: 'Syntax',
  invalid: 'Syntax',
  regexp: 'Syntax',
  bracket: 'Syntax',
}

const roleName = (role: ColorRole) => Str.capitalize(Str.noCase(role))
const isColor: (value: string) => boolean = Schema.is(Palette.fields.canvas)
const isName = Schema.is(ColorTheme.fields.name)

const variant = (seed: ColorTheme, mode: ColorMode): typeof Variant.Type => ({
  palette: seed[mode],
  unfinished: {},
  overrides: Struct.pick(seed[mode], seed.overrides?.[mode] ?? []),
})

const editColor = (model: Model, role: ColorRole, value: string): typeof Variant.Type => {
  const { mode, editing } = model
  const current = model.variants[mode]
  const color = value.startsWith('#') ? value : `#${value}`

  if (!isColor(color)) {
    return { ...current, unfinished: { ...current.unfinished, [role]: value } }
  }

  const unfinished = Struct.omit(current.unfinished, [role])
  const palette = { ...current.palette, [role]: color }

  if (role !== 'canvas' && role !== 'accent') {
    return { palette, unfinished, overrides: { ...current.overrides, [role]: color } }
  }

  const { overrides } = current

  return {
    palette:
      editing === 'simple'
        ? { ...generatePalette(mode, palette.canvas, palette.accent), ...overrides }
        : palette,
    unfinished,
    overrides,
  }
}

const nameError = (name: string, taken: ReadonlyArray<string>) => {
  const trimmed = name.trim()

  if (!isName(trimmed)) {
    return trimmed === '' ? 'Enter a theme name.' : 'Use at most 48 characters.'
  }

  return taken.some((other) => other.toLowerCase() === trimmed.toLowerCase())
    ? 'This theme name is already in use.'
    : null
}

const colorError = (model: Model) => {
  for (const mode of ColorMode.literals) {
    const [role] = Struct.keys(model.variants[mode].unfinished)

    if (role !== undefined) {
      return `${Str.capitalize(mode)} · ${roleName(role)} needs a six-digit hex color.`
    }
  }

  return null
}

const segments = <V extends string>(
  options: Schema.Codec<V, string> & { readonly literals: ReadonlyArray<V> },
  label: string,
  picked: (value: V) => typeof ThemeEditorMessage.Type,
) => {
  const Group = makeRadioGroup({ value: options })
  const items = options.literals.map((value) => ({ value }))

  return (h: H, selected: V) =>
    Group(h, {
      key: label,
      props: { value: selected, items },
      onEmit: { Picked: ({ value }) => picked(value) },
      view: (radios) =>
        radios.root(h.div.class('segmented').attr('aria-label', label)).children(
          items.map(({ value }) =>
            radios
              .radio({
                element: h.button.key(value).attr('type', 'button').class('segmented-item'),
                value,
              })
              .children(Str.capitalize(value)),
          ),
        ),
    })
}

const modeSwitch = segments(ColorMode, 'Variant', (mode) => ThemeEditorMessage.PickedMode({ mode }))

const editingSwitch = segments(Editing, 'Color controls', (editing) =>
  ThemeEditorMessage.PickedEditing({ editing }),
)

const saveOnEnter = ({ key, composing }: { readonly key: string; readonly composing: boolean }) =>
  key === 'Enter' && !composing ? ThemeEditorMessage.RequestedSave() : undefined

const colorField = (h: H, model: Model, role: ColorRole) => {
  const { mode } = model
  const { palette, unfinished } = model.variants[mode]
  const label = roleName(role)
  const id = `theme-color-${role}`

  const edited = ({ value }: { readonly value: string }) =>
    ThemeEditorMessage.EditedColor({ mode, role, value })

  return h.div
    .key(role)
    .class('theme-color-field')
    .children(
      h.label.attr('for', id).children(label),
      h.div.class('theme-color-inputs').children(
        h.input
          .class('theme-color-picker')
          .attrs({ type: 'color', 'aria-label': `Pick ${label}` })
          .value(palette[role])
          .on('input', edited),
        h.input
          .class(inputClass({ size: 'sm' }))
          .attrs({
            id,
            'aria-invalid': unfinished[role] === undefined ? undefined : 'true',
            autocomplete: 'off',
            spellcheck: 'false',
            placeholder: '#RRGGBB',
          })
          .value(unfinished[role] ?? palette[role])
          .on('input', edited)
          .on('keydown', saveOnEnter, { preventDefault: true }),
      ),
    )
}

const advancedColors = (h: H, model: Model) => {
  const query = model.search.trim().toLowerCase()

  const matches = ColorRole.literals.filter((role) =>
    `${group[role]} ${roleName(role)} ${role}`.toLowerCase().includes(query),
  )

  const groups = Map.groupBy(matches, (role) => group[role])

  return h.div.class('theme-advanced').children(
    h.input
      .class(inputClass({ size: 'sm' }))
      .attrs({ type: 'search', placeholder: 'Search colors', 'aria-label': 'Search colors' })
      .value(model.search)
      .on('input', ({ value }) => ThemeEditorMessage.EditedSearch({ search: value })),
    h.div.class('theme-role-list').children(
      groups.size === 0 &&
        h.p.class('dialog-note').attr('role', 'status').children('No colors found.'),
      ...Array.from(groups, ([title, roles]) =>
        h.section
          .key(title)
          .class('theme-role-group')
          .children(
            h.h3.children(title),
            roles.map((role) => colorField(h, model, role)),
          ),
      ),
    ),
  )
}

const simpleColors = (h: H, model: Model) =>
  h.div
    .class('theme-simple')
    .children(
      colorField(h, model, 'canvas'),
      colorField(h, model, 'accent'),
      h.p
        .class('dialog-note')
        .children('Changing these colors generates a palette and keeps your advanced edits.'),
    )

const footer = (h: H, error: string | null) =>
  h.div.class('dialog-footer').children(
    h.p
      .class('dialog-status')
      .attr('role', 'status')
      .children(error ?? ''),
    h.div.class('dialog-actions').children(
      h.button
        .class(buttonClass({ variant: 'ghost' }))
        .attr('type', 'button')
        .on('click', ThemeEditorMessage.ClickedCancel())
        .children('Cancel'),
      h.button
        .class(buttonClass({ variant: 'primary' }))
        .attr('type', 'button')
        .disabled(error !== null)
        .on('click', ThemeEditorMessage.RequestedSave())
        .children('Save theme'),
    ),
  )

export const ThemeEditor = Html.component({
  name: 'ThemeEditor',
  props: ThemeEditorProps,
  model: ThemeEditorModel,
  message: ThemeEditorMessage,
  events: ThemeEditorEvents,
  restore: false,
}).make({
  init: ({ props: { seed, mode } }) => ({
    name: seed.name,
    mode,
    variants: { light: variant(seed, 'light'), dark: variant(seed, 'dark') },
    editing: 'simple',
    search: '',
  }),
  update: {
    EditedName: ($, { name }) => $.evolve({ name }),
    PickedMode: ($, { mode }) => $.evolve({ mode }),
    PickedEditing: ($, { editing }) => $.evolve({ editing }),
    EditedSearch: ($, { search }) => $.evolve({ search }),
    EditedColor: ($, { mode, role, value }) =>
      mode !== $.model.mode
        ? $.model
        : $.evolve({ variants: { ...$.model.variants, [mode]: editColor($.model, role, value) } }),
    ClickedReset: ($) => {
      const { variants, mode } = $.model

      return $.evolve({ variants: { ...variants, [mode]: variant($.props.seed, mode) } })
    },
    ClickedCancel: ($) => $.emit(ThemeEditorEvents.Cancelled()),
    RequestedSave: ($) => {
      const { name, variants } = $.model

      if (nameError(name, $.props.taken) || colorError($.model)) {
        return $.model
      }

      const light = Struct.keys(variants.light.overrides)
      const dark = Struct.keys(variants.dark.overrides)

      const colors = {
        name: name.trim(),
        light: variants.light.palette,
        dark: variants.dark.palette,
      }

      const theme = light.length || dark.length ? { ...colors, overrides: { light, dark } } : colors

      return $.emit(ThemeEditorEvents.Saved({ theme }))
    },
  },
  view: (h, model) => {
    const problem = nameError(model.name, h.props.taken)

    return h.div.class('theme-editor').children(
      h.div.class('dialog-body').children(
        h.div.class('theme-editor-row').children(
          h.input
            .class(inputClass({ size: 'sm' }))
            .attrs({
              'aria-label': 'Theme name',
              'aria-invalid': problem === null ? undefined : 'true',
              placeholder: 'Theme name',
              autocomplete: 'off',
            })
            .value(model.name)
            .on('input', ({ value }) => ThemeEditorMessage.EditedName({ name: value }))
            .on('keydown', saveOnEnter, { preventDefault: true }),
          modeSwitch(h, model.mode),
        ),
        themeConversation(h, model.variants[model.mode].palette),
        hasLowContrast(model.variants[model.mode].palette) &&
          h.p
            .class('dialog-note')
            .attr('role', 'status')
            .children('Some text has low contrast. Check the preview before saving.'),
        h.div.class('theme-editor-row').children(
          editingSwitch(h, model.editing),
          h.button
            .class(buttonClass({ variant: 'ghost', size: 'xs' }))
            .attr('type', 'button')
            .on('click', ThemeEditorMessage.ClickedReset())
            .children(icon(h, 'retry'), `Reset ${model.mode}`),
        ),
        model.editing === 'simple' ? simpleColors(h, model) : advancedColors(h, model),
      ),
      footer(h, problem ?? colorError(model)),
    )
  },
})
