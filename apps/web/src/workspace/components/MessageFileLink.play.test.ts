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

const thread = ThreadId.make('files')
const path = 'work/notes.md'

const Link = Html.component({
  name: 'FileMessage',
  props: Schema.Struct({ thread: ThreadId }),
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: {},
  view: (h) =>
    MessageFileLinkNoDeps(h, {
      key: 'file',
      props: { thread: h.props.thread, path, line: 2, column: 3 },
      slots: { label: h.strong.children('Meeting notes') },
    }),
})

const trigger = button('Meeting notes')
const download = button('Download')
const close = button('Close preview')

const notes = (text: string) =>
  decodeMessageFile({ name: 'notes.md', mediaType: 'text/markdown', base64: btoa(text) })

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
