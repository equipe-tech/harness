import { InputAttachment } from '@harness/contracts/input-attachment'
import { Schema } from 'effect'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html, HtmlCommand } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { namedHint } from '#components/ControlHint'
import { dialogFrame } from '#components/DialogFrame'
import type { DialogParts } from '#components/DialogFrame'
import { icon } from '#components/Icon'

import { ImageKey } from '../attachment-draft.ts'
import {
  Drawing,
  editedLabel,
  erasedMark,
  finishedLabel,
  finishedStroke,
  MarkupColor,
  MarkupStroke,
  MarkupTool,
  openedLabel,
  pickedColor,
  pickedTool,
  startedDrawing,
  undoneMarkup,
} from '../image-markup.ts'
import { FlattenMarkup } from '../markup-export.ts'
import { MarkupSize } from '../markup-stroke.ts'
import { markupView } from './MarkupView.ts'
import { PreviewImage } from './PreviewImage.ts'
import { UploadImage } from './UploadImage.ts'
import { ZoomViewer } from './ZoomViewer.ts'

const save = Schema.Natural

const DraftImageViewerMessage = UiSchema.TaggedEnum({
  RequestedClose: {},
  ClickedClose: {},
  FailedImage: { file: Schema.instanceOf(File) },
  ClickedDraw: {},
  CancelledDrawing: {},
  MeasuredImage: { size: MarkupSize },
  PickedTool: { tool: MarkupTool },
  PickedColor: { color: MarkupColor },
  PressedSurface: {
    x: Schema.Number,
    y: Schema.Number,
    scale: Schema.Number,
    arrow: Schema.NullOr(Schema.Number),
  },
  StartedStroke: {},
  FinishedStroke: { stroke: Schema.NullOr(MarkupStroke) },
  EditedLabel: { text: Schema.String },
  EnteredLabel: {},
  ClickedUndo: {},
  ClickedDone: {},
  FlattenedMarkup: { save, file: Schema.NullOr(Schema.instanceOf(File)) },
  UploadedMarkup: { save, file: Schema.instanceOf(File), attachment: InputAttachment },
  FailedMarkup: { save },
})

const DraftImageViewerEvents = UiSchema.TaggedEnum({
  Closed: {},
  Replaced: { key: ImageKey, file: Schema.instanceOf(File), attachment: InputAttachment },
})

const DrawButton = Html.ref('DrawOnImage', 'button')
const DoneButton = Html.ref('FinishDrawing', 'button')

const ViewerDef = Html.component({
  name: 'DraftImageViewer',
  props: Schema.Struct({
    image: Schema.NullOr(Schema.Struct({ key: ImageKey, file: Schema.instanceOf(File) })),
    editable: Schema.Boolean,
  }),
  model: Schema.Struct({
    drawing: Schema.NullOr(Drawing),
    unavailable: Schema.NullOr(Schema.instanceOf(File)),
    saves: Schema.Natural,
  }),
  message: DraftImageViewerMessage,
  events: DraftImageViewerEvents,
})

type H = Html.H<typeof DraftImageViewerMessage.Type>

const reader = ViewerDef.update(($) => $.model)

type Update = Parameters<typeof reader>[0]

const currentDrawing = ({
  model: { drawing },
  props: { image },
}: {
  readonly model: { readonly drawing: Drawing | null }
  readonly props: Update['props']
}) => (drawing !== null && drawing.file === image?.file ? drawing : undefined)

const focusDone = HtmlCommand.focus(DoneButton, () => Component.noop, { preventScroll: true })

const exited = ($: Update) =>
  $.evolve({ drawing: null }).run(
    HtmlCommand.focus(DrawButton, () => Component.noop, { preventScroll: true }),
  )

const changed = ($: Update, change: (drawing: Drawing) => Drawing) => {
  const drawing = currentDrawing($)

  return drawing === undefined || drawing.save !== null
    ? $.model
    : $.evolve({ drawing: change(drawing) })
}

const savingDrawing = ($: Update, attempt: number) => {
  const drawing = currentDrawing($)

  return drawing?.save === attempt ? drawing : undefined
}

const saveMarkup = ($: Update) => {
  const drawing = currentDrawing($)

  if (drawing === undefined || drawing.stroking || drawing.save !== null) {
    return $.model
  }

  const finished = finishedLabel(drawing)
  const { file, marks, size } = finished

  if (marks.length === 0 || size === null) {
    return exited($)
  }

  const attempt = $.model.saves + 1

  return $.evolve({
    saves: attempt,
    drawing: { ...finished, save: attempt, failed: false },
  }).run(
    FlattenMarkup.make({ file, marks, size }).pipe(
      Command.map((marked) =>
        DraftImageViewerMessage.FlattenedMarkup({ save: attempt, file: marked }),
      ),
    ),
  )
}

const failedMarkup = ($: Update, attempt: number) => {
  const drawing = savingDrawing($, attempt)

  return drawing === undefined
    ? $.model
    : $.evolve({ drawing: { ...drawing, save: null, failed: true } })
}

const viewerTools = (h: H, dialog: DialogParts, drawable: boolean) =>
  h.div.class('draft-image-tools').children(
    h.button
      .ref(DrawButton)
      .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
      .attrs({ type: 'button', ...namedHint('Draw on image') })
      .disabled(!drawable)
      .on('click', DraftImageViewerMessage.ClickedDraw())
      .children(icon(h, 'pen')),
    dialog
      .initialFocus(h.button.class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true })))
      .attrs({ type: 'button', ...namedHint('Close image') })
      .on('click', DraftImageViewerMessage.ClickedClose())
      .children(icon(h, 'close')),
  )

const markupMessages = {
  measured: (size: MarkupSize) => DraftImageViewerMessage.MeasuredImage({ size }),
  tool: (tool: MarkupTool) => DraftImageViewerMessage.PickedTool({ tool }),
  color: (color: MarkupColor) => DraftImageViewerMessage.PickedColor({ color }),
  pressed: DraftImageViewerMessage.PressedSurface,
  started: DraftImageViewerMessage.StartedStroke(),
  finished: DraftImageViewerMessage.FinishedStroke,
  edited: (text: string) => DraftImageViewerMessage.EditedLabel({ text }),
  entered: DraftImageViewerMessage.EnteredLabel(),
  undo: DraftImageViewerMessage.ClickedUndo(),
  done: DraftImageViewerMessage.ClickedDone(),
  cancelled: DraftImageViewerMessage.CancelledDrawing(),
}

export const DraftImageViewer = ViewerDef.make({
  init: () => ({ drawing: null, unavailable: null, saves: 0 }),
  update: {
    RequestedClose: ($) => {
      const drawing = currentDrawing($)

      if (drawing === undefined) {
        return $.evolve({ drawing: null }).emit(DraftImageViewerEvents.Closed())
      }

      return drawing.label === null
        ? exited($)
        : $.evolve({ drawing: { ...drawing, label: null } }).run(focusDone)
    },
    ClickedClose: ($) => $.evolve({ drawing: null }).emit(DraftImageViewerEvents.Closed()),
    FailedImage: ($, { file }) => $.evolve({ unavailable: file }),
    ClickedDraw: ($) => {
      const { image, editable } = $.props

      return image === null || !editable
        ? $.model
        : $.evolve({ drawing: startedDrawing(image.file) }).run(focusDone)
    },
    CancelledDrawing: ($) => exited($),
    MeasuredImage: ($, { size }) => changed($, (drawing) => ({ ...drawing, size })),
    PickedTool: ($, { tool }) => changed($, (drawing) => pickedTool(drawing, tool)),
    PickedColor: ($, { color }) => changed($, (drawing) => pickedColor(drawing, color)),
    PressedSurface: ($, { x, y, scale, arrow }) => {
      const drawing = currentDrawing($)

      if (drawing === undefined || drawing.save !== null) {
        return $.model
      }

      return drawing.tool === 'Text'
        ? $.evolve({ drawing: openedLabel(drawing, { x, y }, scale) })
        : $.evolve({ drawing: erasedMark(drawing, { x, y }, arrow) }).run(focusDone)
    },
    StartedStroke: ($) => {
      const drawing = currentDrawing($)

      return drawing === undefined
        ? $.model
        : $.evolve({ drawing: { ...drawing, stroking: true } }).run(focusDone)
    },
    FinishedStroke: ($, { stroke }) => changed($, (drawing) => finishedStroke(drawing, stroke)),
    EditedLabel: ($, { text }) => changed($, (drawing) => editedLabel(drawing, text)),
    EnteredLabel: ($) => {
      const drawing = currentDrawing($)

      return drawing === undefined
        ? $.model
        : $.evolve({ drawing: finishedLabel(drawing) }).run(focusDone)
    },
    ClickedUndo: ($) => changed($, undoneMarkup),
    ClickedDone: ($) => saveMarkup($),
    FlattenedMarkup: ($, { save: attempt, file }) => {
      if (savingDrawing($, attempt) === undefined) {
        return $.model
      }

      return file === null
        ? failedMarkup($, attempt)
        : $.evolve({}).run(
            UploadImage.make({ file }).pipe(
              Command.match({
                onSuccess: (attachment) =>
                  DraftImageViewerMessage.UploadedMarkup({ save: attempt, file, attachment }),
                onFailure: () => DraftImageViewerMessage.FailedMarkup({ save: attempt }),
              }),
            ),
          )
    },
    UploadedMarkup: ($, { save: attempt, file, attachment }) => {
      const { image, editable } = $.props

      if (image === null || savingDrawing($, attempt) === undefined) {
        return $.model
      }

      return editable
        ? exited($).emit(DraftImageViewerEvents.Replaced({ key: image.key, file, attachment }))
        : failedMarkup($, attempt)
    },
    FailedMarkup: ($, { save: attempt }) => failedMarkup($, attempt),
  },
  view: (h, model) => {
    const { image, editable } = h.props
    const drawing = currentDrawing({ model, props: h.props })
    const unavailable = image !== null && model.unavailable === image.file

    return dialogFrame(h, {
      key: 'draft-image',
      open: image !== null,
      closed: DraftImageViewerMessage.RequestedClose(),
      pinned: drawing !== undefined,
      viewportClass: 'draft-image-viewport',
      popup: (dialog) =>
        image !== null &&
        dialog
          .popup(h.div.class('dialog draft-image-dialog'))
          .attr('aria-label', image.file.name)
          .children(
            h.div
              .class('draft-image-preview')
              .attr('data-covered', drawing === undefined ? undefined : '')
              .children(
                ZoomViewer(h, {
                  key: image.key,
                  props: { label: image.file.name },
                  onEmit: { PressedOutside: () => DraftImageViewerMessage.ClickedClose() },
                  slots: {
                    tools: viewerTools(h, dialog, editable && !unavailable),
                    content: unavailable
                      ? h.p
                          .class('draft-image-unavailable')
                          .attr('role', 'alert')
                          .children('This image could not be shown.')
                      : h.img
                          .attrs({ alt: image.file.name })
                          .on('error', DraftImageViewerMessage.FailedImage({ file: image.file }))
                          .onMount(PreviewImage({ file: image.file })),
                  },
                }),
              ),
            drawing !== undefined && markupView(h, drawing, DoneButton, markupMessages),
          ),
    })
  },
})
