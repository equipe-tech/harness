import { Effect, Schema, Stream } from 'effect'
import { Command, Component, Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { Dialog } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { exportMermaid, MermaidFormat } from '../mermaid-export.ts'
import { MermaidImage, renderMermaid } from '../mermaid-renderer.ts'
import { changedWrap, codeWrap, CodeWraps, wrapReads } from './CodeBlock.ts'
import { CopyButton } from './CopyButton.ts'
import { PreviewImage } from './PreviewImage.ts'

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
  zoom: Schema.Number,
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
  ChangedZoom: { zoom: Schema.Number },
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

const ZoomDiagram = Mount.make(
  'ZoomDiagram',
  { args: { zoom: Schema.Number, ratio: Schema.Number } },
  (area: HTMLElement, _initial, changes) =>
    changes.pipe(
      Stream.runForEach(({ zoom, ratio }) =>
        Effect.sync(() => {
          const x = (area.scrollLeft + area.clientWidth / 2) / area.scrollWidth
          const y = (area.scrollTop + area.clientHeight / 2) / area.scrollHeight

          area.style.setProperty('--mermaid-width', `min(${zoom}cqw, ${zoom * ratio}cqh)`)

          area.scrollLeft = x * area.scrollWidth - area.clientWidth / 2
          area.scrollTop = y * area.scrollHeight - area.clientHeight / 2
        }),
      ),
      Effect.as(Component.noop),
    ),
)

const controls = buttonClass({ variant: 'ghost', size: 'xs' })
const iconButton = buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true })
const zoomSteps = [50, 75, 100, 125, 150, 200, 300, 400, 600, 800]

const sourceToggle = (h: H, source: boolean) =>
  h.button
    .class(controls)
    .attrs({ type: 'button', 'aria-label': source ? 'Show diagram' : 'Show source' })
    .on('click', MermaidBlockMessage.ToggledSource())
    .children(source ? 'Diagram' : 'Source')

const diagramNotice = (h: H, image: Diagram | null | undefined) =>
  !image &&
  h.div
    .class('mermaid-notice')
    .attr('role', 'status')
    .children(image === null ? 'Could not render diagram' : 'Rendering diagram…')

const zoomControls = (h: H, zoom: number) => {
  const step = zoomSteps.indexOf(zoom)

  const button = (label: string, text: string, target: number | undefined) =>
    h.button
      .class(controls)
      .attrs({ type: 'button', 'aria-label': label, title: label })
      .disabled(target === undefined)
      .on('click', MermaidBlockMessage.ChangedZoom({ zoom: target ?? zoom }))
      .children(text)

  return h.div
    .class('mermaid-zoom')
    .children(
      button('Zoom out', '−', zoomSteps[step - 1]),
      button('Reset zoom', `${zoom}%`, 100),
      button('Zoom in', '+', zoomSteps[step + 1]),
      h.span.class('visually-hidden').attr('role', 'status').children(`Zoom ${zoom}%`),
    )
}

const exporting = (download: Model['download']) => download === 'PNG' || download === 'SVG'

const exportControls = (h: H, download: Model['download']) =>
  h.div.class('mermaid-exports').children(
    MermaidFormat.literals.map((format) =>
      h.button
        .class(controls)
        .attrs({ type: 'button', 'aria-label': `Export ${format}`, title: `Export ${format}` })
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
          .attrs({ 'aria-label': 'Expand diagram', title: 'Expand diagram' })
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
                h.div.class('mermaid-tools').children(
                  zoomControls(h, model.zoom),
                  exportControls(h, model.download),
                  h.div.class('mermaid-window').children(
                    h.button
                      .class(iconButton)
                      .attrs({
                        type: 'button',
                        'aria-label': 'Full screen',
                        'aria-pressed': `${model.fullscreen}`,
                        title: model.fullscreen ? 'Exit full screen' : 'Full screen',
                      })
                      .on('click', MermaidBlockMessage.ToggledFullscreen())
                      .children(icon(h, model.fullscreen ? 'collapse' : 'expand')),
                    dialog
                      .close(h.button.class(iconButton))
                      .attrs({ 'aria-label': 'Close diagram', title: 'Close diagram' })
                      .children(icon(h, 'close')),
                  ),
                ),
                model.download === 'Failed' &&
                  h.div.class('mermaid-notice').attr('role', 'alert').children('Export failed'),
                h.div
                  .class('mermaid-stage')
                  .attrs({ tabindex: '0', role: 'region', 'aria-label': 'Diagram viewer' })
                  .onMount(ZoomDiagram({ zoom: model.zoom, ratio: image.ratio }))
                  .children(diagramImage(h, image, model.revision)),
              ),
          ),
        ),
      ),
  })

const currentImage = (model: Model, props: typeof MermaidBlockProps.Type) => {
  const { drawing } = model

  return drawing?.block === props.block && drawing.code === props.code ? drawing.image : undefined
}

const resetViewer = { expanded: false, fullscreen: false, zoom: 100 }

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
    ChangedZoom: ($, { zoom }) => $.evolve({ zoom }),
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
          : image &&
              h.div.class('mermaid-preview').children(diagramImage(h, image, model.revision)),
      )
  },
})
