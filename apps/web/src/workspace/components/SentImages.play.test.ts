import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import { Effect } from 'effect'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { TestHost } from 'effect/ui/testing'

import { imageAttachment } from '../../../../../packages/agent-loop/src/attachment.fixture.ts'
import { GetThreadAttachment } from '../../queries/GetThreadAttachment.ts'
import { SentImagesNoDeps } from './SentImages.ts'

const thread = ThreadId.make('thread-images')

const second = {
  ...imageAttachment,
  id: AttachmentId.make('b'.repeat(64)),
  name: 'reopen-screen.png',
}

test('enlarges the sent image that the user clicks', async () => {
  const fetched: Array<unknown> = []

  const images = SentImagesNoDeps.pipe(
    Component.provide(
      GetThreadAttachment.toLayer(
        Effect.succeed((args) =>
          Effect.sync(() => {
            fetched.push(args)

            return new Blob([args.attachmentId], { type: 'image/png' })
          }),
        ),
      ),
    ),
  )

  const dialog = HtmlLocator.role('dialog', { name: second.name })

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(images, { thread, attachments: [imageAttachment, second] })

    yield* play.expect(dialog).toHaveCount(0)

    yield* play.click(HtmlLocator.role('button', { name: `Enlarge ${second.name}` }))

    yield* play.expect(dialog).toHaveCount(1)

    yield* play
      .expect(HtmlLocator.role('img', { name: second.name }))
      .toHaveAttribute('alt', second.name)

    yield* play.click(HtmlLocator.role('button', { name: 'Close image' }))

    yield* play.expect(dialog).toHaveCount(0)
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)

  expect(fetched).toEqual([
    { id: thread, attachmentId: imageAttachment.id },
    { id: thread, attachmentId: second.id },
  ])
})
