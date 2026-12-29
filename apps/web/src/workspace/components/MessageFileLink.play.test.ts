import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer, Schema } from 'effect'
import { Component } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { HtmlLocator, HtmlPlay, TestFiles } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { button } from '../../projects/components/project-dialog-play.test-utils.ts'
import { GetMessageFile } from '../../queries/GetMessageFile.ts'
import { decodeMessageFile } from '../message-file-preview.ts'
import { CopyText } from '../thread-organization.ts'
import { RevealMessageFile } from './MessageFileActions.ts'
import { MessageFileLinkNoDeps } from './MessageFileLink.ts'
import { PreviewImage } from './PreviewImage.ts'

const thread = ThreadId.make('files')
const path = 'work/notes.md'

const Link = Html.component({
  name: 'FileMessage',
  props: Schema.Struct({
    thread: ThreadId,
    imagePath: Schema.optionalKey(Schema.String),
    deferred: Schema.optionalKey(Schema.Boolean),
  }),
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: {},
  view: (h) =>
    MessageFileLinkNoDeps(h, {
      key: 'file',
      props: h.props.imagePath
        ? {
            thread: h.props.thread,
            path: h.props.imagePath,
            image: true,
            deferred: h.props.deferred,
          }
        : { thread: h.props.thread, path, line: 2, column: 3 },
      slots: { label: h.strong.children(h.props.imagePath ?? 'Meeting notes') },
    }),
})

const trigger = button('Meeting notes')
const download = button('Download')
const close = button('Close preview')

const notes = (text: string) =>
  decodeMessageFile({ name: 'notes.md', mediaType: 'text/markdown', base64: btoa(text) })

const chart = { thread, imagePath: 'chart.png' }
const openChart = Locator.and(Locator.tag('button'), Locator.attr('title', chart.imagePath))
const thumbnail = Locator.inside(openChart, Locator.tag('img'))
const enlarged = Locator.inside(HtmlLocator.role('dialog'), Locator.tag('img'))

const imageRead = (base64: string) =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>()
    const ready = yield* Deferred.make<void>()

    const preview = yield* decodeMessageFile({
      name: chart.imagePath,
      mediaType: 'image/png',
      canReveal: false,
      base64,
    })

    return {
      read: Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(ready)),
        Effect.as(preview),
      ),
      started: Deferred.isDone(started),
      release: Deferred.succeed(ready, undefined),
      mount: PreviewImage({ file: preview.file }),
    }
  })

const mountChart = Effect.gen(function* () {
  const inline = yield* imageRead('AQI=')
  const dialog = yield* imageRead('AP+A')

  const link = Link.pipe(
    Component.provide(
      Layer.mergeAll(
        CopyText.layer,
        RevealMessageFile.toLayer(() => Effect.void),
        GetMessageFile.toLayer(
          Effect.succeed(({ id, path: requested, attempt }) => {
            if (id !== thread || requested !== chart.imagePath) {
              return Effect.never
            }

            return attempt === 0 ? inline.read : dialog.read
          }),
        ),
      ),
    ),
  )

  const play = yield* HtmlPlay.make(link, chart)

  expect(yield* inline.started).toBe(true)

  return { play, inline, dialog }
})

const expectChartDownload = Effect.gen(function* () {
  const files = yield* TestFiles.downloads
  const bytes = yield* Effect.forEach(files, (file) => Effect.promise(() => file.bytes()))

  expect(bytes).toEqual([new Uint8Array([0, 255, 128])])
})

test('keeps the loaded thumbnail during refresh but downloads only the fresh dialog image', async () => {
  await Effect.gen(function* () {
    const { play, inline, dialog } = yield* mountChart

    yield* inline.release

    yield* play.expectMount(thumbnail, inline.mount)

    yield* play.click(openChart)

    expect(yield* dialog.started).toBe(true)

    yield* play.expectMount(thumbnail, inline.mount)

    yield* play.expect(enlarged).toBeAbsent()

    yield* play.expect(download).toBeDisabled()

    yield* dialog.release

    yield* play.expectMount(enlarged, dialog.mount)

    yield* play.expect(button('Reveal')).toBeAbsent()

    yield* play.click(download)

    yield* expectChartDownload
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(TestFiles.layer, TestHost.layer())),
    Effect.runPromise,
  )
})

test('reads a deferred image once, when it is first revealed', async () => {
  const requests: Array<string> = []

  await Effect.gen(function* () {
    const link = Link.pipe(
      Component.provide(
        Layer.mergeAll(
          CopyText.layer,
          RevealMessageFile.toLayer(() => Effect.void),
          GetMessageFile.toLayer(
            Effect.succeed(({ path: requested }) => {
              requests.push(requested)

              return Effect.never
            }),
          ),
        ),
      ),
    )

    const play = yield* HtmlPlay.make(link, { ...chart, deferred: true })

    yield* play.expect(HtmlLocator.role('status')).toHaveText('Loading image…')

    expect(requests).toEqual([])

    for (const deferred of [false, true, false]) {
      play.root.setProps({ ...chart, deferred })

      yield* play.expect(HtmlLocator.role('status')).toHaveText('Loading image…')

      expect(requests).toEqual([chart.imagePath])
    }
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)
})

test('downloads the dialog bytes after a pending thumbnail finishes late', async () => {
  await Effect.gen(function* () {
    const { play, inline, dialog } = yield* mountChart

    yield* play.click(openChart)

    expect(yield* dialog.started).toBe(true)

    yield* play.expect(download).toBeDisabled()

    yield* dialog.release

    yield* play.expectMount(enlarged, dialog.mount)

    yield* play.expect(download).toBeDisabled(false)

    yield* play.expect(thumbnail).toBeAbsent()

    yield* inline.release

    yield* play.expectMount(thumbnail, inline.mount)

    yield* play.expectMount(enlarged, dialog.mount)

    yield* play.click(download)

    yield* expectChartDownload
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(TestFiles.layer, TestHost.layer())),
    Effect.runPromise,
  )
})

test.each([
  { owner: 'thread', next: { ...chart, thread: ThreadId.make('different') } },
  { owner: 'path', next: { ...chart, imagePath: 'other.png' } },
])('drops the loaded image when the $owner changes during refresh', async ({ next }) => {
  await Effect.gen(function* () {
    const { play, inline, dialog } = yield* mountChart

    yield* inline.release

    yield* play.expectMount(thumbnail, inline.mount)

    yield* play.click(openChart)

    yield* play.expectMount(thumbnail, inline.mount)

    play.root.setProps(next)

    yield* dialog.release

    yield* play.expect(HtmlLocator.role('dialog')).toBeAbsent()

    yield* play.expect(Locator.tag('img')).toBeAbsent()
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)
})

test.each([
  { reason: 'NotFound', text: 'File not found or unavailable to this thread.' },
  { reason: 'AttachmentTooLarge', text: 'This file is too large to preview or download.' },
] as const)('explains an inline image that fails with $reason', async ({ reason, text }) => {
  await Effect.gen(function* () {
    const link = Link.pipe(
      Component.provide(
        Layer.mergeAll(
          CopyText.layer,
          RevealMessageFile.toLayer(() => Effect.void),
          GetMessageFile.toLayer(Effect.succeed(() => new WorkspaceError({ reason }))),
        ),
      ),
    )

    const play = yield* HtmlPlay.make(link, chart)

    yield* play.expect(HtmlLocator.role('status')).toHaveText(`${text}chart.png`)
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)
})

test('drops the previous download on reopen and saves the newly displayed bytes', async () => {
  const requests: Array<unknown> = []

  await Effect.gen(function* () {
    const ready = yield* Deferred.make<void>()

    const link = Link.pipe(
      Component.provide(
        Layer.mergeAll(
          CopyText.layer,
          RevealMessageFile.toLayer(() => Effect.void),
          GetMessageFile.toLayer(
            Effect.succeed(({ id, path: requested }) => {
              requests.push({ id, path: requested })

              return requests.length === 1
                ? notes('before\nold')
                : Deferred.await(ready).pipe(Effect.andThen(notes('after\r\nnew')))
            }),
          ),
        ),
      ),
    )

    const play = yield* HtmlPlay.make(link, { thread })

    expect(requests).toEqual([])

    yield* play.click(trigger)

    yield* play.expect(Locator.tag('mark')).toHaveText('old')

    yield* play.click(close)

    yield* play.click(trigger)

    yield* play.expect(Locator.tag('mark')).toBeAbsent()

    yield* play.expect(download).toBeDisabled()

    yield* Deferred.succeed(ready, undefined)

    yield* play.expect(Locator.tag('mark')).toHaveText('new')

    yield* play.click(download)

    const files = yield* TestFiles.downloads

    expect(files.map((file) => file.name)).toEqual(['notes.md'])

    const contents = yield* Effect.forEach(files, (file) => Effect.promise(() => file.text()))

    expect(contents).toEqual(['after\r\nnew'])
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(TestFiles.layer, TestHost.layer())),
    Effect.runPromise,
  )

  expect(requests).toEqual([
    { id: thread, path },
    { id: thread, path },
  ])
})

test('retries a failed read and targets copy and reveal at the path without line coordinates', async () => {
  const copied: Array<string> = []
  const revealed: Array<unknown> = []

  await Effect.gen(function* () {
    const reveal = yield* Deferred.make<void, WorkspaceError>()

    const link = Link.pipe(
      Component.provide(
        Layer.mergeAll(
          GetMessageFile.toLayer(
            Effect.succeed(({ attempt }) =>
              attempt === 1
                ? Effect.fail(new WorkspaceError({ reason: 'NotFound' }))
                : notes('one\ntwo'),
            ),
          ),
          CopyText.toLayer(({ text }) =>
            Effect.sync(() => {
              copied.push(text)
            }),
          ),
          RevealMessageFile.toLayer((request) => {
            revealed.push(request)

            return Deferred.await(reveal)
          }),
        ),
      ),
    )

    const play = yield* HtmlPlay.make(link, { thread })

    yield* play.click(trigger)

    yield* play.expect(HtmlLocator.role('alert')).toExist()

    yield* play.expect(button('Reveal')).toBeDisabled()

    yield* play.expect(download).toBeDisabled()

    yield* play.click(button('Try again'))

    yield* play.expect(Locator.tag('mark')).toHaveText('two')

    yield* play.click(button('Reveal'))

    yield* play.expect(button('Revealing…')).toBeDisabled()

    yield* play.click(button('Copy path'))

    yield* Deferred.fail(reveal, new WorkspaceError({ reason: 'Unavailable' }))

    yield* play.expect(button('Reveal failed')).toBeDisabled(false)
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)

  expect(copied).toEqual(['work/notes.md'])
  expect(revealed).toEqual([{ id: thread, path: 'work/notes.md' }])
})

test('closes a reused link on thread change and ignores the old reveal response', async () => {
  await Effect.gen(function* () {
    const pending = yield* Deferred.make<void>()

    const link = Link.pipe(
      Component.provide(
        Layer.mergeAll(
          GetMessageFile.toLayer(Effect.succeed(({ id }) => notes(`notes\n${id}`))),
          CopyText.layer,
          RevealMessageFile.toLayer(() => Deferred.await(pending)),
        ),
      ),
    )

    const play = yield* HtmlPlay.make(link, { thread })

    yield* play.click(trigger)

    yield* play.click(button('Reveal'))

    yield* play.expect(button('Revealing…')).toBeDisabled()

    play.root.setProps({ thread: ThreadId.make('different') })

    yield* play.expect(HtmlLocator.role('dialog')).toBeAbsent()

    yield* play.click(trigger)

    yield* Deferred.succeed(pending, undefined)

    yield* play.expect(Locator.tag('mark')).toHaveText('different')

    yield* play.expect(button('Reveal')).toBeDisabled(false)
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)
})
