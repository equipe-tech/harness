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

const clip =
  'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAIXEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHYTbuMU6uEElTDZ1OsggE0TbuMU6uEHFO7a1OsggIB7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsirXsYMPQkBNgI1MYXZmNjMuMTYuMTAwV0GNTGF2ZjYzLjE2LjEwMESJiEBpAAAAAAAAFlSua9euAQAAAAAAAE7XgQFzxYj5tUDMvk1MmZyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhAvrwgDgkLCBQLqBJJqBAlWwhFW5gQFV7oEA7AEAAAAAAAACAAASVMNn/HNzoGPAgGfImkWjh0VOQ09ERVJEh41MYXZmNjMuMTYuMTAwc3PWY8CLY8WI+bVAzL5NTJlnyKFFo4dFTkNPREVSRIeUTGF2YzYzLjI0LjEwMCBsaWJ2cHhnyKFFo4hEVVJBVElPTkSHkzAwOjAwOjAwLjIwMDAwMDAwMAAfQ7Z1x+eBAKPCgQAAgJADAJ0BKkAAJAAARwiFhYiFhIgCAgJ1qgP4A/oCBzt54s8zHl4A/vvo///p99mDOOf/T8H/62A2QBTf9aAAHFO7a5G7j7OBALeK94EB8YIBtfCBAw=='

const tone =
  'UklGRmYDAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgATElTVBoAAABJTkZPSVNGVA4AAABMYXZmNjMuMTYuMTAwAGRhdGEgAwAAgYWKjY+PjoqFgHt2cnBwcXV5foSJjY+PjouGgXx3c3BwcXR4fYOIjI+PjoyHgn13c3BwcHN3fYKHjI6Pj4yIg314dHFwcHN3fIGGi46Pj42JhH55dXFwcHJ2e4CFio6Pj42KhYB6dXJwcHF1en+EiY2Pj46KhoF7dnJwcHF0eX6DiIyPj46Lh4J8d3NwcHFzeH2DiIyPkI+MiIN9eHRxcHBzd3yCh4uOj4+MiIN+eXRxcHBydnuBhoqOj4+NiYR/enVxcHBydXp/hYqNj4+OioWAe3ZycHBxdXl+hImNj4+Oi4aBfHdzcHBxdHh9g4iMj4+OjIeCfXdzcHBwc3d8goeMjo+PjIiDfXh0cXBwc3d8gYaLjo+PjYmEfnl1cXBwcnZ7gIWKjo+PjYqFgHp1cnBwcXV6f4SJjY+PjoqGgXt2cnBwcXR5foOIjI+PjouHgnx3c3BwcXR4fYKIjI+Pj4yIgn14dHFwcHN3fIKHi46Pj4yIg355dHFwcHJ2e4GGio6Pj42JhH96dXFwcHJ1eoCFio2Pj46KhYB7dnJwcHF1eX6EiY2Pj46LhoF8d3NwcHF0eH2DiIyPj46Mh4J9d3NwcHBzd32Ch4yOj4+MiIN9eHRxcHBzd3yBhouOj4+NiYR+eXVxcHBydnuAhYqOj4+NioWAenVycHBxdXp/hImNj4+OioaBe3ZycHBxdHl+g4iMj4+Oi4eCfHdzcHBxc3h9g4iMj5CPjIiDfXh0cXBwc3d8goeLjo+PjIiDfnl0cXBwcnZ7gYaKjo+PjYmEf3p1cXBwcnV6f4WKjY+PjoqFgHt2cnBwcXV5foSJjY+PjouGgXx3c3BwcXR4fYOIjI+PjoyHgn13c3BwcHN3fIKHjI6Pj4yIg314dHFwcHN3fIGGi46Pj42JhH55dXFwcHJ2e4CFio6Pj42KhYB6dXJwcHF1en+EiY2Pj46KhoF7dnJwcHF0eX6DiIyPj46Lh4J8d3NwcHF0eH2CiIyPj4+MiIJ9eHRxcHBzd3yCh4uOj4+MiIN+eXRxcHBydnuBhoqOj4+NiYR/enVxcHBydXo='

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
      case 'clip.webm':
        return decodeMessageFile({ name, mediaType: 'video/webm', base64: clip })
      case 'tone.wav':
        return decodeMessageFile({ name, mediaType: 'audio/wav', base64: tone })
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
          key: 'clip',
          props: { thread, path: 'clip.webm', image: true, alt: 'Recording' },
          slots: { label: 'Recording' },
        }),
        MessageFileLinkNoDeps(h, {
          key: 'tone',
          props: { thread, path: 'tone.wav' },
          slots: { label: 'Tone' },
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

BrowserHost.mount(links, {}, document.body).pipe(Layer.launch, Effect.runFork)
