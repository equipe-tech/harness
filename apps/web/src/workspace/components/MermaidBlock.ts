import { Schema, Stream } from 'effect'
import { Command, Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { Dialog } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { describedHint, namedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'

import { exportMermaid, MermaidFormat } from '../mermaid-export.ts'
import { MermaidImage, renderMermaid } from '../mermaid-renderer.ts'
import { changedWrap, codeWrap, CodeWraps, wrapReads } from './CodeBlock.ts'
import { CopyButton } from './CopyButton.ts'
import { InlineZoom } from './InlineZoom.ts'
import { PreviewImage } from './PreviewImage.ts'
import { ZoomViewer } from './ZoomViewer.ts'

const MermaidBlockProps = Schema.Struct({ code: Schema.String, block: Schema.String })

const Drawing = Schema.Struct({
  ...MermaidBlockProps.fields,
  image: Schema.NullOr(MermaidImage),
})

const MermaidBlockModel = Schema.Struct({
  drawing: Schema.NullOr(Drawing),
  revision: Schema.Number,
  source: Schema.Boolean,
  wrapLines: Schema.Boolean,
  expanded: Schema.Boolean,
  fullscreen: Schema.Boolean,
  exportRequest: Schema.Number,
  download: Schema.Literals(['Idle', 'SVG', 'PNG', 'Failed']),
})

export const MermaidBlockMessage = UiSchema.TaggedEnum({
  RenderedDiagram: Drawing.fields,
  FailedImage: { revision: Schema.Number },
  ToggledSource: {},
  ToggledLineWrap: { pressed: Schema.Boolean },
  OpenedDiagram: {},
  ClosedDiagram: {},
  ToggledFullscreen: {},
  ClickedExport: { format: MermaidFormat },
  SettledExport: { request: Schema.Number, ok: Schema.Boolean },
})

type H = Html.H<typeof MermaidBlockMessage.Type>

type Model = typeof MermaidBlockModel.Type

type Diagram = typeof MermaidImage.Type

const RenderDiagram = Mount.makeStream(
  'RenderDiagram',
  { args: MermaidBlockProps },
  (host: HTMLElement, _initial, changes) =>
    changes.pipe(
      Stream.switchMap((props) =>
        renderMermaid(host, props.code).pipe(Stream.map((image) => ({ ...props, image }))),
      ),
    ),
)

export const ExportDiagram = Command.make(
  'workspace/ExportDiagram',
  { args: { file: Schema.instanceOf(Blob), format: MermaidFormat } },
  ({ file, format }) => exportMermaid(file, format),
)

const controls = buttonClass({ variant: 'ghost', size: 'xs' })
const iconButton = buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true })

const sourceToggle = (h: H, source: boolean) =>
  h.button
    .class(controls)
    .attrs({
      type: 'button',
      'aria-label': source ? 'Show diagram' : 'Show source',
      'data-thread-find-reveal': source ? undefined : 'block',
    })
    .on('click', MermaidBlockMessage.ToggledSource())
    .children(source ? 'Diagram' : 'Source')

const diagramNotice = (h: H, image: Diagram | null | undefined) =>
  !image &&
  h.div
    .class('mermaid-notice')
    .attrs({ role: 'status', 'data-thread-find-ignore': '' })
    .children(image === null ? 'Could not render diagram' : 'Rendering diagram…')

const exporting = (download: Model['download']) => download === 'PNG' || download === 'SVG'

const exportControls = (h: H, download: Model['download']) =>
  h.div.class('mermaid-exports').children(
    MermaidFormat.literals.map((format) =>
      h.button
        .class(controls)
        .attrs({ type: 'button', ...namedHint(`Export ${format}`) })
        .disabled(exporting(download))
        .on('click', MermaidBlockMessage.ClickedExport({ format }))
        .children(download === format ? 'Saving…' : format),
    ),
  )

const diagramImage = (h: H, { file, alt }: Diagram, revision: number) =>
  h.img
    .key(`image-${revision}`)
    .attrs({ alt })
    .on('error', MermaidBlockMessage.FailedImage({ revision }))
    .onMount(PreviewImage({ file }))

const diagramDialog = (h: H, model: Model, image: Diagram) =>
  Dialog(h, {
    key: 'diagram',
    props: { open: model.expanded, modal: true },
    onEmit: {
      RequestedOpen: () => MermaidBlockMessage.OpenedDiagram(),
      RequestedClose: () => MermaidBlockMessage.ClosedDiagram(),
      Settled: () => undefined,
    },
    view: (dialog) =>
      h.div.class('dialog-host').children(
        dialog
          .trigger(h.button.class(iconButton))
          .attr('aria-label', 'Expand diagram')
          .children(icon(h, 'expand')),
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div.class('dialog-backdrop')),
          dialog.viewport(h.div.class('dialog-viewport mermaid-viewport')).children(
            dialog
              .popup(h.div.class('dialog mermaid-dialog'))
              .attrs({
                'aria-label': 'Mermaid diagram',
                'data-fullscreen': model.fullscreen ? '' : undefined,
              })
              .children(
                ZoomViewer(h, {
                  key: 'viewer',
                  props: { label: 'Diagram viewer', ratio: image.ratio },
                  slots: {
                    tools: [
                      exportControls(h, model.download),
                      h.div.class('mermaid-window').children(
                        h.button
                          .class(iconButton)
                          .attrs({
                            type: 'button',
                            'aria-label': 'Full screen',
                            'aria-pressed': `${model.fullscreen}`,
                            ...describedHint(model.fullscreen ? 'Exit full screen' : 'Full screen'),
                          })
                          .on('click', MermaidBlockMessage.ToggledFullscreen())
                          .children(icon(h, model.fullscreen ? 'collapse' : 'expand')),
                        dialog
                          .close(h.button.class(iconButton))
                          .attr('aria-label', 'Close diagram')
                          .children(icon(h, 'close')),
                      ),
                    ],
                    content: diagramImage(h, image, model.revision),
                  },
                }),
                model.download === 'Failed' &&
                  h.div.class('mermaid-notice').attr('role', 'alert').children('Export failed'),
              ),
          ),
        ),
      ),
  })

const currentImage = (model: Model, props: typeof MermaidBlockProps.Type) => {
  const { drawing } = model

  return drawing?.block === props.block && drawing.code === props.code ? drawing.image : undefined
}

const resetViewer = { expanded: false, fullscreen: false }

export const MermaidBlock = Html.component({
  name: 'MermaidBlock',
  props: MermaidBlockProps,
  reads: wrapReads,
  model: MermaidBlockModel,
  message: MermaidBlockMessage,
}).make({
  init: () => ({
    ...resetViewer,
    drawing: null,
    revision: 0,
    source: false,
    wrapLines: false,
    exportRequest: 0,
    download: 'Idle',
  }),
  update: {
    RenderedDiagram: ($, { block, code, image }) => {
      if (block !== $.props.block || code !== $.props.code) {
        return $.model
      }

      const previous = currentImage($.model, $.props)
      const viewer = previous && image ? $.model : { ...resetViewer, source: false }

      return $.evolve({
        ...viewer,
        drawing: { block, code, image },
        revision: $.model.revision + 1,
        download: previous !== undefined && exporting($.model.download) ? $.model.download : 'Idle',
      })
    },
    FailedImage: ($, { revision }) =>
      revision === $.model.revision && currentImage($.model, $.props)
        ? $.evolve({ ...resetViewer, drawing: { ...$.props, image: null } })
        : $.model,
    ToggledSource: ($) => $.evolve({ source: !$.model.source }),
    ToggledLineWrap: ($, { pressed }) =>
      $.reads.wrapped === undefined
        ? $.evolve({ wrapLines: pressed })
        : $.send(
            CodeWraps,
            changedWrap($.props.block, { language: 'mermaid', code: $.props.code }, pressed),
          ),
    OpenedDiagram: ($) => $.evolve({ expanded: true }),
    ClosedDiagram: ($) => $.evolve(resetViewer),
    ToggledFullscreen: ($) => $.evolve({ fullscreen: !$.model.fullscreen }),
    ClickedExport: ($, { format }) => {
      const image = currentImage($.model, $.props)

      if (!image || exporting($.model.download)) {
        return $.model
      }

      const request = $.model.exportRequest + 1

      return $.evolve({ download: format, exportRequest: request }).run(
        ExportDiagram.make({ file: image.file, format }).pipe(
          Command.map((ok) => MermaidBlockMessage.SettledExport({ request, ok })),
        ),
      )
    },
    SettledExport: ($, { request, ok }) =>
      request === $.model.exportRequest && exporting($.model.download)
        ? $.evolve({ download: ok ? 'Idle' : 'Failed' })
        : $.model,
  },
  view: (h, model) => {
    const image = currentImage(model, h.props)

    const wrap =
      image === null || (image && model.source)
        ? codeWrap(
            h,
            { ...h.props, language: 'mermaid' },
            model.wrapLines,
            MermaidBlockMessage.ToggledLineWrap,
          )
        : undefined

    return h.div
      .class('code-block mermaid-block')
      .onMount(RenderDiagram(h.props).pipe(Mount.map(MermaidBlockMessage.RenderedDiagram)))
      .children(
        h.div
          .class('code-block-header')
          .attr('data-thread-find-ignore', '')
          .children(
            h.span.class('code-block-language truncate').children('mermaid'),
            h.div
              .class('code-block-actions')
              .children(
                image && sourceToggle(h, model.source),
                wrap?.toggle,
                CopyButton(h, { key: 'copy', props: { text: h.props.code, label: 'Copy code' } }),
                image && diagramDialog(h, model, image),
              ),
          ),
        diagramNotice(h, image),
        wrap
          ? wrap.pre.children(h.code.children(h.props.code))
          : [
              image &&
                h.div.class('mermaid-preview').children(
                  InlineZoom(h, {
                    key: 'inline',
                    props: { label: 'Mermaid diagram' },
                    slots: { content: diagramImage(h, image, model.revision) },
                  }),
                ),
              h.div.attr('hidden', '').children(h.props.code),
            ],
      )
  },
})
