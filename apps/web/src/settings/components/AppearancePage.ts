import { Layer, Schema } from 'effect'
import { Command, Component, Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { Dialog, makeRadioGroup, makeSelect } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'
import { styleVariables } from '#components/StyleVariables'

import {
  BackgroundImageFailure,
  RemoveBackgroundImage,
  SaveBackgroundImage,
} from '../background-image.ts'
import {
  BackgroundEffect,
  backgroundFraming,
  backgroundFramingOrder,
  backgroundLevelOrder,
  backgroundLevels,
  defaultBackground,
  ditherLevelOrder,
  ditherLevels,
} from '../background.ts'
import type { Background, BackgroundFraming, BackgroundLevel, DitherLevel } from '../background.ts'
import { ChatWidth, Preferences, Theme, WorkDisplay } from '../preferences.ts'
import { backdrop, paintBackdrop } from './Backdrop.ts'
import { rangeRow } from './RangeRow.ts'
import { settingsSelectRow } from './SettingsSelect.ts'
import { MeasureSheetRatio } from './SheetRatio.ts'
import { workDisplaySection } from './WorkDisplaySection.ts'

const ThemeGroup = makeRadioGroup({ value: Theme })

const EffectSelect = makeSelect({ value: BackgroundEffect })

const ChatWidthSelect = makeSelect({ value: ChatWidth })

const widths = ChatWidth.literals.map((value) => ({ value, label: value }))

const CropRatio = styleVariables('CropRatio')

const effects = BackgroundEffect.literals.map((value) => ({ value, label: value }))

const Framing = Schema.Struct({
  zoom: Schema.Number,
  focusX: Schema.Number,
  focusY: Schema.Number,
})

type Framing = typeof Framing.Type

const Level = Schema.Literals([
  'brightness',
  'blur',
  'imageOpacity',
  'bottomFade',
  'overlayOpacity',
  'inputOpacity',
  'ditherSize',
  'ditherStrength',
  'ditherContrast',
])

const FramingKey = Schema.Literals(['zoom', 'focusX', 'focusY'])

const Files = Schema.Array(Schema.instanceOf(File))

export const AppearancePageEvents = UiSchema.TaggedEnum({
  RequestedPreferences: { preferences: Preferences },
  ChangedImage: { image: Schema.NullOr(Schema.instanceOf(Blob)) },
})

export const AppearancePageMessage = UiSchema.TaggedEnum({
  PickedTheme: { theme: Theme },
  ChangedWidthMenu: { open: Schema.Boolean },
  PickedChatWidth: { chatWidth: ChatWidth },
  ChangedWorkDisplayMenu: { open: Schema.Boolean },
  PickedWorkDisplay: { workDisplay: WorkDisplay },
  ChoseImage: { files: Files },
  SavedImage: { image: Schema.instanceOf(Blob) },
  FailedImage: { reason: BackgroundImageFailure },
  ClickedRemoveImage: {},
  RemovedImage: {},
  ChangedEffectMenu: { open: Schema.Boolean },
  PickedEffect: { effect: BackgroundEffect },
  MovedLevel: { level: Level, value: Schema.Number },
  ClickedReset: {},
  OpenedCrop: {},
  MovedFraming: { key: FramingKey, value: Schema.Number },
  ClosedCrop: {},
  AppliedCrop: {},
  MeasuredSheet: { ratio: Schema.Number },
})

const AppearancePageModel = Schema.Struct({
  widthMenu: Schema.Boolean,
  workDisplayMenu: Schema.Boolean,
  effectMenu: Schema.Boolean,
  reading: Schema.Boolean,
  failure: Schema.NullOr(BackgroundImageFailure),
  crop: Schema.NullOr(Framing),
  sheetRatio: Schema.Number,
})

type AppearancePageMessage = typeof AppearancePageMessage.Type

type H = Html.H<AppearancePageMessage>

const failureText: Record<BackgroundImageFailure, string> = {
  Unreadable: 'Could not read that image. Choose a PNG, JPEG, WebP, or GIF file.',
  TooLarge: 'That image is too large. Choose one under 32 MB and 40 megapixels.',
  Unstorable: 'The browser could not store that image. Choose a smaller one.',
  RemovalFailed: 'The browser could not remove the saved image. Try again.',
}

const themeWindow = (h: H) =>
  h.span
    .class('theme-window')
    .children(
      h.span
        .class('theme-window-bar')
        .children(h.span.class('theme-window-title'), h.span.class('theme-window-dot')),
      h.span.class('theme-window-line'),
    )

const themePreview = (h: H, theme: Theme) =>
  theme === 'System'
    ? h.span
        .class('theme-preview theme-preview-system')
        .children(
          h.span.class('theme-half theme-light').children(themeWindow(h)),
          h.span.class('theme-half theme-dark').children(themeWindow(h)),
        )
    : h.span.class(`theme-preview theme-${theme.toLowerCase()}`).children(themeWindow(h))

const themeSection = (h: H, theme: Theme) =>
  h.section
    .class('settings-section')
    .attr('aria-labelledby', 'settings-theme')
    .children(
      h.h2.class('settings-section-title').attr('id', 'settings-theme').children('Theme'),
      h.div.class('settings-rows').children(
        ThemeGroup(h, {
          props: { value: theme, items: Theme.literals.map((value) => ({ value })) },
          onEmit: { Picked: ({ value }) => AppearancePageMessage.PickedTheme({ theme: value }) },
          view: (group) =>
            group
              .root(h.div.class('settings-row theme-options').attr('aria-label', 'Theme'))
              .children(
                ...Theme.literals.map((value) =>
                  group
                    .radio({
                      element: h.button.key(value).class('theme-option').attr('type', 'button'),
                      value,
                    })
                    .children(
                      h.span.class('theme-frame').children(themePreview(h, value)),
                      h.span.class('theme-label').children(value),
                    ),
                ),
              ),
        }),
      ),
    )

const imageInput = (h: H, label: string, glyph: IconName, disabled: boolean) =>
  h.label
    .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
    .attr('title', label)
    .children(
      icon(h, glyph),
      h.span.class('visually-hidden').children(label),
      h.input
        .attrs({ type: 'file', accept: 'image/*' })
        .disabled(disabled)
        .class('visually-hidden')
        .value('')
        .on('change', ({ files }) => AppearancePageMessage.ChoseImage({ files })),
    )

const imageRow = (h: H, image: Blob | null, reading: boolean) =>
  h.div.class('settings-row').children(
    h.span.class('settings-row-title').children('Dashboard background'),
    h.div.class('settings-row-control background-actions').children(
      reading && h.span.class('settings-row-detail').attr('role', 'status').children('Saving…'),
      image !== null &&
        h.span
          .class('background-thumbnail')
          .onMount(paintBackdrop(defaultBackground, image))
          .attr('aria-hidden', 'true'),
      image !== null &&
        h.button
          .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
          .attrs({ type: 'button', 'aria-label': 'Crop background', title: 'Crop background' })
          .disabled(reading)
          .on('click', AppearancePageMessage.OpenedCrop())
          .children(icon(h, 'crop')),
      imageInput(
        h,
        image === null ? 'Choose background' : 'Change background',
        image === null ? 'plus' : 'imageEdit',
        h.isRunning(RemoveBackgroundImage),
      ),
      image !== null &&
        h.button
          .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
          .attrs({
            type: 'button',
            'aria-label': 'Remove background',
            title: 'Remove background',
          })
          .disabled(reading)
          .on('click', AppearancePageMessage.ClickedRemoveImage())
          .children(icon(h, 'trash')),
    ),
  )

const previewComposer = (h: H) =>
  h.div
    .class('backdrop-preview-composer composer')
    .children(
      h.div
        .class('backdrop-preview-field composer-raised')
        .children(
          h.span.class('backdrop-preview-placeholder').children('Ask anything'),
          h.div
            .class('backdrop-preview-bar')
            .children(
              icon(h, 'plus'),
              h.span.class('backdrop-preview-send').children(icon(h, 'send')),
            ),
        ),
    )

const previewRow = (h: H, background: Background, image: Blob) =>
  h.div.class('settings-row backdrop-preview-row').children(
    h.div
      .class('backdrop-preview')
      .attrs({ 'aria-hidden': 'true', 'data-backdrop': '' })
      .onMount(paintBackdrop(background, image))
      .children(backdrop(h, background, image), previewComposer(h)),
  )

const cropped = (crop: Framing): Background => ({ ...defaultBackground, bottomFade: 0, ...crop })

const cropDialog = (h: H, image: Blob | null, crop: Framing | null, ratio: number) =>
  Dialog(h, {
    key: 'background-crop',
    props: { open: crop !== null && image !== null },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => AppearancePageMessage.ClosedCrop(),
      Settled: () => undefined,
    },
    view: (dialog) =>
      h.div.class('dialog-host').children(
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div.class('dialog-backdrop')),
          dialog.viewport(h.div.class('dialog-viewport')).children(
            dialog.popup(h.div.class('dialog crop-dialog')).children(
              h.div
                .class('dialog-header')
                .children(dialog.title(h.h2.class('dialog-title')).children('Crop background')),
              crop !== null &&
                image !== null &&
                h.div.class('dialog-body crop-body').children(
                  h.div
                    .class('crop-stage')
                    .onMount(CropRatio({ variables: { '--crop-ratio': `${ratio}` } }))
                    .children(
                      h.div
                        .class('crop-frame')
                        .attr('data-backdrop', '')
                        .onMount(paintBackdrop(cropped(crop), image))
                        .children(backdrop(h, cropped(crop), image)),
                    ),
                  h.div
                    .class('settings-rows')
                    .children(
                      ...backgroundFramingOrder.map((key: BackgroundFraming) =>
                        rangeRow(h, `crop-${key}`, backgroundFraming[key], crop[key], (value) =>
                          AppearancePageMessage.MovedFraming({ key, value }),
                        ),
                      ),
                    ),
                ),
              h.div.class('dialog-footer').children(
                h.div.class('dialog-status'),
                h.div.class('dialog-actions').children(
                  dialog
                    .initialFocus(dialog.close(h.button.class(buttonClass({ variant: 'ghost' }))))
                    .children('Cancel'),
                  h.button
                    .class(buttonClass({ variant: 'primary' }))
                    .attr('type', 'button')
                    .on('click', AppearancePageMessage.AppliedCrop())
                    .children('Apply'),
                ),
              ),
            ),
          ),
        ),
      ),
  })

const withBackground = (preferences: Preferences, change: Partial<Background>) =>
  AppearancePageEvents.RequestedPreferences({
    preferences: { ...preferences, background: { ...preferences.background, ...change } },
  })

const framingOf = ({ zoom, focusX, focusY }: Background): Framing => ({ zoom, focusX, focusY })

export const AppearancePageNoDeps = Html.component({
  name: 'AppearancePage',
  props: Schema.Struct({
    preferences: Preferences,
    image: Schema.NullOr(Schema.instanceOf(Blob)),
  }),
  model: AppearancePageModel,
  message: AppearancePageMessage,
  events: AppearancePageEvents,
}).make({
  init: () => ({
    widthMenu: false,
    workDisplayMenu: false,
    effectMenu: false,
    reading: false,
    failure: null,
    crop: null,
    sheetRatio: 16 / 9,
  }),
  update: {
    ChangedWidthMenu: ($, { open }) => $.evolve({ widthMenu: open }),
    PickedChatWidth: ($, { chatWidth }) =>
      $.evolve({ widthMenu: false }).emit(
        AppearancePageEvents.RequestedPreferences({
          preferences: { ...$.props.preferences, chatWidth },
        }),
      ),
    ChangedWorkDisplayMenu: ($, { open }) => $.evolve({ workDisplayMenu: open }),
    PickedWorkDisplay: ($, { workDisplay }) =>
      $.evolve({ workDisplayMenu: false }).emit(
        AppearancePageEvents.RequestedPreferences({
          preferences: { ...$.props.preferences, workDisplay },
        }),
      ),
    PickedTheme: ($, { theme }) =>
      $.emit(
        AppearancePageEvents.RequestedPreferences({
          preferences: { ...$.props.preferences, theme },
        }),
      ),
    ChoseImage: ($, { files: [file] }) =>
      file === undefined
        ? $.model
        : $.evolve({ reading: true, failure: null }).run(
            SaveBackgroundImage.make({ file }).pipe(
              Command.match({
                onSuccess: (image) => AppearancePageMessage.SavedImage({ image }),
                onFailure: (reason) => AppearancePageMessage.FailedImage({ reason }),
              }),
            ),
          ),
    SavedImage: ($, { image }) =>
      $.evolve({ reading: false, crop: null })
        .emit(AppearancePageEvents.ChangedImage({ image }))
        .emit(withBackground($.props.preferences, framingOf(defaultBackground))),
    FailedImage: ($, { reason }) => $.evolve({ reading: false, failure: reason }),
    ClickedRemoveImage: ($) =>
      $.model.reading
        ? $.model
        : $.evolve({ reading: true, failure: null }).run(
            RemoveBackgroundImage.make().pipe(
              Command.match({
                onSuccess: () => AppearancePageMessage.RemovedImage(),
                onFailure: (reason) => AppearancePageMessage.FailedImage({ reason }),
              }),
            ),
          ),
    RemovedImage: ($) =>
      $.evolve({ reading: false, crop: null }).emit(
        AppearancePageEvents.ChangedImage({ image: null }),
      ),
    ChangedEffectMenu: ($, { open }) => $.evolve({ effectMenu: open }),
    PickedEffect: ($, { effect }) =>
      $.evolve({ effectMenu: false }).emit(withBackground($.props.preferences, { effect })),
    MovedLevel: ($, { level, value }) =>
      $.emit(withBackground($.props.preferences, { [level]: value })),
    ClickedReset: ($) => $.emit(withBackground($.props.preferences, defaultBackground)),
    OpenedCrop: ($) => $.evolve({ crop: framingOf($.props.preferences.background) }),
    MovedFraming: ($, { key, value }) =>
      $.evolve({ crop: (crop) => (crop === null ? crop : { ...crop, [key]: value }) }),
    ClosedCrop: ($) => $.evolve({ crop: null }),
    AppliedCrop: ($) =>
      $.model.crop === null
        ? $.model
        : $.evolve({ crop: null }).emit(withBackground($.props.preferences, $.model.crop)),
    MeasuredSheet: ($, { ratio }) => $.evolve({ sheetRatio: ratio }),
  },
  view: (h, model) => {
    const { preferences, image } = h.props
    const { background } = preferences

    return h.div
      .class('settings-page')
      .onMount(
        MeasureSheetRatio().pipe(
          Mount.map((ratio) => AppearancePageMessage.MeasuredSheet({ ratio })),
        ),
      )
      .children(
        h.h1.class('settings-title').children('Appearance'),
        themeSection(h, preferences.theme),
        h.div.class('settings-rows').children(
          settingsSelectRow(h, 'Chat width', ChatWidthSelect, {
            key: 'chat-width',
            open: model.widthMenu,
            value: preferences.chatWidth,
            items: widths,
            picked: (chatWidth) => AppearancePageMessage.PickedChatWidth({ chatWidth }),
            changedOpen: (open) => AppearancePageMessage.ChangedWidthMenu({ open }),
          }),
        ),
        workDisplaySection(h, preferences.workDisplay, model.workDisplayMenu, {
          picked: (workDisplay) => AppearancePageMessage.PickedWorkDisplay({ workDisplay }),
          changedOpen: (open) => AppearancePageMessage.ChangedWorkDisplayMenu({ open }),
        }),
        h.section
          .class('settings-section')
          .attr('aria-labelledby', 'settings-background')
          .children(
            h.h2
              .class('settings-section-title')
              .attr('id', 'settings-background')
              .children('Background'),
            h.div.class('settings-rows').children(
              imageRow(h, image, model.reading),
              model.failure !== null &&
                h.p
                  .class('settings-row settings-row-error')
                  .attr('role', 'alert')
                  .children(failureText[model.failure]),
              settingsSelectRow(h, 'Background effect', EffectSelect, {
                key: 'background-effect',
                open: model.effectMenu,
                value: background.effect,
                items: effects,
                picked: (effect) => AppearancePageMessage.PickedEffect({ effect }),
                changedOpen: (open) => AppearancePageMessage.ChangedEffectMenu({ open }),
              }),
              image !== null && previewRow(h, background, image),
              ...(background.effect === 'Dither'
                ? ditherLevelOrder.map((level: DitherLevel) =>
                    rangeRow(
                      h,
                      `background-${level}`,
                      ditherLevels[level],
                      background[level],
                      (value) => AppearancePageMessage.MovedLevel({ level, value }),
                    ),
                  )
                : []),
              ...backgroundLevelOrder.map((level: BackgroundLevel) =>
                rangeRow(
                  h,
                  `background-${level}`,
                  backgroundLevels[level],
                  background[level],
                  (value) => AppearancePageMessage.MovedLevel({ level, value }),
                ),
              ),
              h.div.class('settings-row settings-row-end').children(
                h.button
                  .class(buttonClass({ variant: 'ghost', size: 'sm' }))
                  .attr('type', 'button')
                  .on('click', AppearancePageMessage.ClickedReset())
                  .children('Reset to defaults'),
              ),
            ),
          ),
        cropDialog(h, image, model.crop, model.sheetRatio),
      )
  },
})

export const AppearancePage = AppearancePageNoDeps.pipe(
  Component.provide(Layer.mergeAll(SaveBackgroundImage.layer, RemoveBackgroundImage.layer)),
)
