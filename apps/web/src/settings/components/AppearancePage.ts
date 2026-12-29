import { Layer, Schema, Struct } from 'effect'
import { Command, Component, Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { makeSelect } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { dialogFrame } from '#components/DialogFrame'
import { icon } from '#components/Icon'
import { styleVariables } from '#components/StyleVariables'

import {
  BackgroundImageFailure,
  RemoveBackgroundImage,
  SaveBackgroundImage,
  WallpaperOperation,
} from '../background-image.ts'
import {
  BackgroundEffect,
  backgroundFraming,
  backgroundLevels,
  defaultBackground,
  ditherLevels,
} from '../background.ts'
import type { Background } from '../background.ts'
import { ChatWidth, ComposerStyle, Preferences, WorkDisplay } from '../preferences.ts'
import { backdrop, paintBackdrop } from './Backdrop.ts'
import { rangeRow } from './RangeRow.ts'
import { segments } from './Segments.ts'
import { settingsSelectRow } from './SettingsSelect.ts'
import { MeasureSheetRatio } from './SheetRatio.ts'
import { switchRow } from './SwitchRow.ts'
import { ThemeGallery } from './ThemeGallery.ts'
import { workDisplaySection } from './WorkDisplaySection.ts'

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

const levelKeys = Struct.keys(backgroundLevels)

const ditherKeys = Struct.keys(ditherLevels)

const framingKeys = Struct.keys(backgroundFraming)

const Level = Schema.Literals([...levelKeys, ...ditherKeys])

const FramingKey = Schema.Literals(framingKeys)

const Files = Schema.Array(Schema.instanceOf(File))

export const AppearancePageEvents = UiSchema.TaggedEnum({
  RequestedPreferences: { preferences: Preferences },
  ChangedImage: { image: Schema.NullOr(Schema.instanceOf(Blob)) },
})

export const AppearancePageMessage = UiSchema.TaggedEnum({
  ChangedAppearance: { preferences: Preferences },
  ChangedWidthMenu: { open: Schema.Boolean },
  PickedChatWidth: { chatWidth: ChatWidth },
  PickedComposerStyle: { composerStyle: ComposerStyle },
  PickedWorkDisplay: { workDisplay: WorkDisplay },
  ToggledDithering: { dithering: Schema.Boolean },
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
  effectMenu: Schema.Boolean,
  operation: WallpaperOperation,
  failure: Schema.NullOr(BackgroundImageFailure),
  crop: Schema.NullOr(Framing),
  sheetRatio: Schema.Number,
})

type AppearancePageMessage = typeof AppearancePageMessage.Type

const composerStyles = segments(
  ComposerStyle,
  'Composer style',
  (composerStyle): AppearancePageMessage =>
    AppearancePageMessage.PickedComposerStyle({ composerStyle }),
)

type H = Html.H<AppearancePageMessage>

const failureText: Record<BackgroundImageFailure, string> = {
  Unreadable: 'Could not read that image. Choose a PNG, JPEG, WebP, or GIF file.',
  TooLarge: 'That image is too large. Choose one under 32 MB and 40 megapixels.',
  Unstorable: 'The browser could not store that image. Choose a smaller one.',
  RemovalFailed: 'The browser could not remove the saved image. Try again.',
}

const previewComposer = (h: H) =>
  h.div
    .class('backdrop-preview-composer composer')
    .children(
      h.div
        .class('backdrop-preview-field composer-raised')
        .children(
          icon(h, 'plus'),
          h.span.class('backdrop-preview-placeholder').children('Ask anything'),
          h.span.class('backdrop-preview-send').children(icon(h, 'send')),
        ),
      h.div.class('backdrop-preview-tray composer-context'),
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
  dialogFrame(h, {
    key: 'background-crop',
    open: crop !== null && image !== null,
    closed: AppearancePageMessage.ClosedCrop(),
    popup: (dialog) =>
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
                ...framingKeys.map((key) =>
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
    effectMenu: false,
    operation: 'Idle',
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
    PickedComposerStyle: ($, { composerStyle }) =>
      $.emit(
        AppearancePageEvents.RequestedPreferences({
          preferences: { ...$.props.preferences, composerStyle },
        }),
      ),
    PickedWorkDisplay: ($, { workDisplay }) =>
      $.emit(
        AppearancePageEvents.RequestedPreferences({
          preferences: { ...$.props.preferences, workDisplay },
        }),
      ),
    ChangedAppearance: ($, { preferences }) =>
      $.emit(AppearancePageEvents.RequestedPreferences({ preferences })),
    ToggledDithering: ($, { dithering }) =>
      $.emit(
        AppearancePageEvents.RequestedPreferences({
          preferences: { ...$.props.preferences, dithering },
        }),
      ),
    ChoseImage: ($, { files: [file] }) =>
      file === undefined || $.model.operation === 'Removing'
        ? $.model
        : $.evolve({ operation: 'Saving', failure: null }).run(
            SaveBackgroundImage.make({ file }).pipe(
              Command.match({
                onSuccess: (image) => AppearancePageMessage.SavedImage({ image }),
                onFailure: (reason) => AppearancePageMessage.FailedImage({ reason }),
              }),
            ),
          ),
    SavedImage: ($, { image }) =>
      $.evolve({ operation: 'Idle', crop: null })
        .emit(AppearancePageEvents.ChangedImage({ image }))
        .emit(withBackground($.props.preferences, framingOf(defaultBackground))),
    FailedImage: ($, { reason }) => $.evolve({ operation: 'Idle', failure: reason }),
    ClickedRemoveImage: ($) =>
      $.model.operation !== 'Idle'
        ? $.model
        : $.evolve({ operation: 'Removing', failure: null }).run(
            RemoveBackgroundImage.make().pipe(
              Command.match({
                onSuccess: () => AppearancePageMessage.RemovedImage(),
                onFailure: (reason) => AppearancePageMessage.FailedImage({ reason }),
              }),
            ),
          ),
    RemovedImage: ($) =>
      $.evolve({ operation: 'Idle', crop: null }).emit(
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
        ThemeGallery(h, {
          props: {
            preferences,
            image,
            operation: model.operation,
            failure: model.failure === null ? null : failureText[model.failure],
          },
          onEmit: {
            RequestedPreferences: ({ preferences }) =>
              AppearancePageMessage.ChangedAppearance({ preferences }),
            ChoseImage: ({ files }) => AppearancePageMessage.ChoseImage({ files }),
            RequestedRemoval: () => AppearancePageMessage.ClickedRemoveImage(),
          },
        }),
        h.div.class('settings-rows').children(
          settingsSelectRow(h, 'Chat width', ChatWidthSelect, {
            key: 'chat-width',
            open: model.widthMenu,
            value: preferences.chatWidth,
            items: widths,
            picked: (chatWidth) => AppearancePageMessage.PickedChatWidth({ chatWidth }),
            changedOpen: (open) => AppearancePageMessage.ChangedWidthMenu({ open }),
          }),
          h.div
            .class('settings-row')
            .children(
              h.span.class('settings-row-title').children('Composer style'),
              composerStyles(h, preferences.composerStyle),
            ),
          switchRow(h, {
            id: 'settings-dithering',
            title: 'Dithering',
            detail: 'Draws usage bars and loading images with a dot pattern.',
            checked: preferences.dithering,
            toggled: (dithering) => AppearancePageMessage.ToggledDithering({ dithering }),
          }),
        ),
        workDisplaySection(h, preferences.workDisplay, (workDisplay) =>
          AppearancePageMessage.PickedWorkDisplay({ workDisplay }),
        ),
        h.section
          .class('settings-section')
          .attr('aria-labelledby', 'settings-background')
          .children(
            h.h2
              .class('settings-section-title')
              .attr('id', 'settings-background')
              .children('Background'),
            h.div.class('settings-rows').children(
              image !== null &&
                h.div.class('settings-row').children(
                  h.span.class('settings-row-title').children('Framing'),
                  h.button
                    .class(buttonClass({ variant: 'secondary', size: 'xs' }))
                    .attr('type', 'button')
                    .disabled(model.operation !== 'Idle')
                    .on('click', AppearancePageMessage.OpenedCrop())
                    .children(icon(h, 'crop'), 'Crop background'),
                ),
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
                ? ditherKeys.map((level) =>
                    rangeRow(
                      h,
                      `background-${level}`,
                      ditherLevels[level],
                      background[level],
                      (value) => AppearancePageMessage.MovedLevel({ level, value }),
                    ),
                  )
                : []),
              ...levelKeys.map((level) =>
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
