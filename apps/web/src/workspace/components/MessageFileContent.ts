import { FileCitation } from '@harness/contracts/source-citation'
import { Effect, Schema } from 'effect'
import { Component, Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { holdsExcerpt } from '../file-excerpt.ts'
import { fileTextClass } from '../file-selection.ts'
import { MessageFilePreview } from '../message-file-preview.ts'
import { PreviewImage, PreviewMedia } from './PreviewImage.ts'
import { ZoomViewer } from './ZoomViewer.ts'

const MessageFileContentMessage = UiSchema.TaggedEnum({ FailedPreview: {} })

const failed = MessageFileContentMessage.FailedPreview()

const policy = "default-src 'none'; script-src 'none'; base-uri 'none'; form-action 'none'"

const PreviewHtml = Mount.make(
  'PreviewHtml',
  { args: { text: Schema.String } },
  (frame: HTMLIFrameElement, { text }) =>
    Effect.tryPromise(async (signal) => {
      const { default: purify } = await import('dompurify')

      if (signal.aborted || !purify.isSupported) {
        return failed
      }

      const template = frame.ownerDocument.createElement('template')

      template.innerHTML = text

      const body = purify.sanitize(template.content, {
        ALLOWED_TAGS: [
          'article',
          'aside',
          'blockquote',
          'br',
          'caption',
          'code',
          'dd',
          'del',
          'details',
          'div',
          'dl',
          'dt',
          'em',
          'figcaption',
          'figure',
          'footer',
          'h1',
          'h2',
          'h3',
          'h4',
          'h5',
          'h6',
          'header',
          'hr',
          'i',
          'b',
          'li',
          'main',
          'mark',
          'ol',
          'p',
          'pre',
          'section',
          'small',
          'span',
          'strong',
          'sub',
          'summary',
          'sup',
          'table',
          'tbody',
          'td',
          'tfoot',
          'th',
          'thead',
          'tr',
          'ul',
        ],
        ALLOWED_ATTR: ['colspan', 'rowspan', 'open'],
        ALLOW_DATA_ATTR: false,
        ALLOW_ARIA_ATTR: false,
      })

      if (!body.trim()) {
        return failed
      }

      frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}"><body>${body}`

      return Component.noop
    }).pipe(Effect.orElseSucceed(() => failed)),
)

const PreviewPdf = Mount.make(
  'PreviewPdf',
  { args: { file: Schema.instanceOf(File) } },
  (frame: HTMLIFrameElement, { file }) => {
    if (frame.ownerDocument.defaultView?.navigator.pdfViewerEnabled === false) {
      return Effect.succeed(failed)
    }

    return Effect.acquireRelease(
      Effect.try(() => URL.createObjectURL(file)),
      (url) => Effect.sync(() => URL.revokeObjectURL(url)),
    ).pipe(
      Effect.map((url) => {
        frame.src = url

        return Component.noop
      }),
      Effect.orElseSucceed(() => failed),
    )
  },
)

const RevealFileLine = Mount.make('RevealFileLine', {}, (target: HTMLElement) =>
  Effect.sync(() => {
    const focus = target.querySelector('[data-column]') ?? target

    const tall = focus.clientHeight > (focus.parentElement?.clientHeight ?? 0)

    focus.scrollIntoView({ block: tall ? 'start' : 'center', inline: 'nearest' })

    return Component.noop
  }),
)

const lineStart = (text: string, line: number) => {
  let start = 0

  for (let current = 1; current < line; current++) {
    const next = text.indexOf('\n', start)

    if (next < 0) {
      return
    }

    start = next + 1
  }

  return start
}

const markedColumn = <M>(h: Html.H<M>, row: string, column?: number) => {
  if (column === undefined || column < 1 || column > row.length) {
    return row
  }

  const index = column - 1
  const start = (row.codePointAt(index - 1) ?? 0) > 0xff_ff ? index - 1 : index
  const end = start + ((row.codePointAt(start) ?? 0) > 0xff_ff ? 2 : 1)

  return [
    row.slice(0, start),
    h.span.attr('data-column', String(column)).children(row.slice(start, end)),
    row.slice(end),
  ]
}

export const citedText = <M>(h: Html.H<M>, { text }: FileCitation) =>
  h.details
    .class('message-file-cited')
    .children(h.summary.children('Cited text'), h.pre.children(text))

const citedLines = <M>(h: Html.H<M>, text: string, citation: FileCitation) => {
  const { startLine, endLine } = citation
  const pre = h.pre.class(fileTextClass).attr('tabindex', '0')

  if (!holdsExcerpt(text, citation)) {
    return h.div
      .class('message-file-missing-line')
      .children(
        h.div
          .class('message-file-changed')
          .children(
            h.span
              .attr('role', 'status')
              .children('The cited lines have changed. The saved text is unchanged.'),
            citedText(h, citation),
          ),
        pre.children(text),
      )
  }

  const start = lineStart(text, startLine) ?? 0
  const end = lineStart(text, endLine + 1) ?? text.length

  return pre.children(
    text.slice(0, start),
    h.mark
      .attr('data-lines', `${startLine}-${endLine}`)
      .onMount(RevealFileLine())
      .children(text.slice(start, end)),
    text.slice(end),
  )
}

const fileText = <M>(h: Html.H<M>, text: string, line?: number, column?: number) => {
  const pre = h.pre.class(fileTextClass).attr('tabindex', '0')

  if (text === '') {
    return h.span.class('message-file-status').children('This file is empty.')
  }

  if (line === undefined || line < 1) {
    return pre.children(text)
  }

  const start = lineStart(text, line)

  if (start === undefined) {
    return h.div
      .class('message-file-missing-line')
      .children(
        h.span
          .class('message-file-status')
          .attr('role', 'status')
          .children(`Line ${line} is outside this file.`),
        pre.children(text),
      )
  }

  const next = text.indexOf('\n', start)
  const end = next < 0 ? text.length : next
  const row = text.slice(start, end)

  return pre.children(
    text.slice(0, start),
    h.mark
      .attr('data-line', String(line))
      .onMount(RevealFileLine())
      .children(markedColumn(h, row, column)),
    text.slice(end),
  )
}

type ShownLines = {
  readonly line?: number | undefined
  readonly column?: number | undefined
  readonly quoted?: FileCitation | undefined
}

const shownText = <M>(h: Html.H<M>, text: string, { line, column, quoted }: ShownLines) =>
  quoted === undefined ? fileText(h, text, line, column) : citedLines(h, text, quoted)

type Media = Extract<MessageFilePreview, { _tag: 'Image' | 'Video' | 'Audio' }>

const mediaView = (
  h: Html.H<typeof MessageFileContentMessage.Type>,
  { _tag, file }: Media,
  alt: string | undefined,
  inline = false,
) => {
  const label = alt ?? file.name
  const size = inline ? 'message-file-thumbnail' : undefined

  switch (_tag) {
    case 'Image':
      return h.img
        .class(size)
        .attr('alt', label)
        .on('error', failed)
        .onMount(PreviewImage({ file }))
    case 'Video':
      return h.video
        .class(size)
        .attrs({
          'aria-label': label,
          preload: 'metadata',
          playsinline: '',
          controls: inline ? undefined : '',
          muted: inline ? '' : undefined,
        })
        .on('error', failed)
        .onMount(PreviewMedia({ file }))
    case 'Audio':
      return h.audio
        .class('message-file-audio')
        .attrs({ 'aria-label': label, preload: 'metadata', controls: '' })
        .on('error', failed)
        .onMount(PreviewMedia({ file }))
  }
}

const mediaPreview = (
  h: Html.H<typeof MessageFileContentMessage.Type>,
  preview: Media,
  alt: string | undefined,
  inline: boolean | undefined,
) =>
  inline || preview._tag === 'Audio'
    ? mediaView(h, preview, alt, inline)
    : ZoomViewer(h, {
        key: 'viewer',
        props: { label: alt ?? preview.file.name },
        slots: { tools: undefined, content: mediaView(h, preview, alt) },
      })

export const MessageFileContent = Html.component({
  name: 'MessageFileContent',
  props: Schema.Struct({
    preview: MessageFilePreview,
    line: Schema.optional(Schema.Number),
    column: Schema.optional(Schema.Number),
    alt: Schema.optional(Schema.String),
    inline: Schema.optional(Schema.Boolean),
    quoted: Schema.optional(FileCitation),
  }),
  model: Schema.Struct({ failed: Schema.Boolean }),
  message: MessageFileContentMessage,
}).make({
  init: () => ({ failed: false }),
  update: { FailedPreview: ($) => $.evolve({ failed: true }) },
  view: (h, model) => {
    const { preview, line, alt, inline } = h.props
    const { file } = preview
    const status = h.span.class('message-file-status')

    if (model.failed) {
      return status.attr('role', 'alert').children('Could not display the preview.')
    }

    const frame = h.iframe
      .class('message-file-frame')
      .attrs({ title: file.name, referrerpolicy: 'no-referrer' })
      .on('error', failed)

    switch (preview._tag) {
      case 'Image':
      case 'Video':
      case 'Audio':
        return mediaPreview(h, preview, alt, inline)
      case 'Pdf':
        return frame.onMount(PreviewPdf({ file }))
      case 'Html':
        return line === undefined
          ? frame.attr('sandbox', '').onMount(PreviewHtml({ text: preview.text }))
          : shownText(h, preview.text, h.props)
      case 'Text':
        return shownText(h, preview.text, h.props)
      case 'Unsupported':
        return status.children('No preview for this file type. Download the file to open it.')
    }
  },
})
