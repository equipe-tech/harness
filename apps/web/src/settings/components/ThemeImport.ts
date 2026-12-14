import { Effect, Schema } from 'effect'
import { Command, UiSchema } from 'effect/ui'
import { Html, HtmlFiles } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { inputClass } from '#components/Input'

import { ColorMode, ColorTheme } from '../theme-colors.ts'
import { parseThemeFile } from '../theme-file.ts'

const limit = 256 * 1024

const ThemeImportMessage = UiSchema.TaggedEnum({
  ChoseFile: { files: Schema.Array(Schema.instanceOf(File)) },
  FinishedRead: { text: Schema.NullOr(Schema.String), request: Schema.Number },
  EditedJson: { text: Schema.String },
  RequestedReview: {},
  ClickedCancel: {},
})

const ReadTheme = Command.make(
  'settings/ReadTheme',
  { args: { file: Schema.instanceOf(File), request: Schema.Number } },
  ({ file, request }) =>
    HtmlFiles.readAsText(file).pipe(
      Effect.match({
        onSuccess: (text) => ThemeImportMessage.FinishedRead({ text, request }),
        onFailure: () => ThemeImportMessage.FinishedRead({ text: null, request }),
      }),
    ),
)

const tooLarge = 'Choose a theme under 256 KB.'

export const ThemeImport = Html.component({
  name: 'ThemeImport',
  props: Schema.Struct({}),
  model: Schema.Struct({
    text: Schema.String,
    request: Schema.Number,
    reading: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
  }),
  message: ThemeImportMessage,
  events: UiSchema.TaggedEnum({
    Reviewed: { theme: ColorTheme, singleMode: Schema.NullOr(ColorMode) },
    Cancelled: {},
  }),
  restore: false,
}).make({
  init: () => ({ text: '', request: 0, reading: false, error: null }),
  update: {
    ChoseFile: ($, { files: [file] }) => {
      if (!file) {
        return $.model
      }

      const request = $.model.request + 1

      return file.size > limit
        ? $.evolve({ request, text: '', reading: false, error: tooLarge })
        : $.evolve({ request, text: '', reading: true, error: null }).run(
            ReadTheme.make({ file, request }),
          )
    },
    FinishedRead: ($, { text, request }) =>
      request === $.model.request
        ? $.evolve({
            reading: false,
            text: text ?? '',
            error: text === null ? 'Could not read the file. Paste the JSON instead.' : null,
          })
        : $.model,
    EditedJson: ($, { text }) =>
      $.evolve({
        text,
        reading: false,
        request: $.model.request + 1,
        error: text.length > limit ? tooLarge : null,
      }),
    RequestedReview: ($) => {
      if ($.model.reading || $.model.text.length > limit) {
        return $.model
      }

      const imported = parseThemeFile($.model.text)

      return imported === null
        ? $.evolve({ error: 'Check the JSON format and color values.' })
        : $.emit({ _tag: 'Reviewed', ...imported })
    },
    ClickedCancel: ($) => $.emit({ _tag: 'Cancelled' }),
  },
  view: (h, model) =>
    h.div.class('theme-editor').children(
      h.div.class('dialog-body').children(
        h.p
          .class('dialog-description')
          .children(
            'Choose a Harness, T3 Code or VS Code JSON file, or paste it below. Only colors are imported.',
          ),
        h.label.class(buttonClass({ variant: 'secondary' })).children(
          'Choose file',
          h.input
            .class('visually-hidden')
            .attrs({ type: 'file', accept: '.json,application/json' })
            .value('')
            .on('change', ({ files }) => ThemeImportMessage.ChoseFile({ files })),
        ),
        h.textarea
          .class(`${inputClass({})} theme-json`)
          .attrs({
            'aria-label': 'Theme JSON',
            spellcheck: 'false',
            placeholder: 'Paste theme JSON',
          })
          .value(model.text)
          .on('input', ({ value }) => ThemeImportMessage.EditedJson({ text: value })),
      ),
      h.div.class('dialog-footer').children(
        h.p
          .class('dialog-status')
          .attr('role', 'status')
          .children(model.reading ? 'Reading…' : (model.error ?? '')),
        h.div.class('dialog-actions').children(
          h.button
            .class(buttonClass({ variant: 'ghost' }))
            .attr('type', 'button')
            .on('click', ThemeImportMessage.ClickedCancel())
            .children('Cancel'),
          h.button
            .class(buttonClass({}))
            .attr('type', 'button')
            .disabled(model.reading || !model.text.trim() || model.text.length > limit)
            .on('click', ThemeImportMessage.RequestedReview())
            .children('Review colors'),
        ),
      ),
    ),
})
