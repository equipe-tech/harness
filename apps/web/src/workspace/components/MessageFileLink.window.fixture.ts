import { ThreadId } from '@harness/contracts/ids'
import { Effect, Layer, Schema } from 'effect'
import { Component } from 'effect/ui'
import { BrowserHost, Html } from 'effect/ui/html'

import { GetMessageFile } from '../../queries/GetMessageFile.ts'
import { decodeMessageFile } from '../message-file-preview.ts'
import { CopyText } from '../thread-organization.ts'
import { RevealMessageFile } from './MessageFileActions.ts'
import { MessageFileLinkNoDeps } from './MessageFileLink.ts'

const thread = ThreadId.make('reports')

const report = `<meta http-equiv="refresh" content="0;url=https://example.invalid">
  <link rel="preconnect" href="https://example.invalid">
  <style>body { background: url(https://example.invalid) }</style>
  <script>window.parent.postMessage('ran', '*')</script>
  <h1>Weekly report</h1><a href="https://example.invalid">Details</a>
  <img src="https://example.invalid"><iframe src="https://example.invalid"></iframe>`

const source = `${'line\n'.repeat(100)}target\n${'line\n'.repeat(100)}`

const files = GetMessageFile.toLayer(
  Effect.succeed(({ path: name }) => {
    switch (name) {
      case 'report.html':
        return decodeMessageFile({ name, mediaType: 'text/html', base64: btoa(report) })
      case 'chart.png':
        return decodeMessageFile({
          name,
          mediaType: 'image/png',
          base64:
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        })
      case 'report.pdf':
        return decodeMessageFile({ name, mediaType: 'application/pdf', base64: btoa('%PDF-1.4') })
      default:
        return decodeMessageFile({ name, mediaType: 'text/plain', base64: btoa(source) })
    }
  }),
)

const links = Html.component({
  name: 'FileLinks',
  model: Schema.Struct({}),
  message: Schema.Never,
})
  .make({
    init: () => ({}),
    update: {},
    view: (h) =>
      h.div.class('markdown').children(
        MessageFileLinkNoDeps(h, {
          key: 'report',
          props: { thread, path: 'report.html' },
          slots: { label: 'Summary' },
        }),
        MessageFileLinkNoDeps(h, {
          key: 'source',
          props: {
            thread,
            path: 'a-long-path-to-the-source-directory/notes.txt',
            line: 101,
            column: 3,
          },
          slots: { label: 'Source' },
        }),
        MessageFileLinkNoDeps(h, {
          key: 'chart',
          props: { thread, path: 'chart.png', image: true, alt: 'Plot' },
          slots: { label: 'Chart' },
        }),
        MessageFileLinkNoDeps(h, {
          key: 'pdf',
          props: { thread, path: 'report.pdf' },
          slots: { label: 'Print' },
        }),
      ),
  })
  .pipe(
    Component.provide(
      Layer.mergeAll(
        files,
        CopyText.layer,
        RevealMessageFile.toLayer(() => Effect.void),
      ),
    ),
  )

Effect.gen(function* () {
  yield* BrowserHost.mountEffect(links, {}, document.body)

  yield* Effect.never
}).pipe(Effect.scoped, Effect.runFork)
