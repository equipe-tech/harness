import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { imageAttachment } from '../../../../../packages/agent-loop/src/attachment.fixture.ts'
import { GetThreadAttachment } from '../../queries/GetThreadAttachment.ts'
import { PreviewImage } from './PreviewImage.ts'
import { SentImageMentionNoDeps, SentImagesNoDeps } from './SentImages.ts'

const thread = ThreadId.make('thread-images')

const second = {
  ...imageAttachment,
  id: AttachmentId.make('b'.repeat(64)),
  name: 'reopen-screen.png',
}

const bytes = new Map([
  [imageAttachment.id, new Blob(['first'], { type: 'image/png' })],
  [second.id, new Blob(['second'], { type: 'image/png' })],
])

const enlarge = (name: string) => HtmlLocator.role('button', { name: `Enlarge ${name}` })

const thumbnail = (name: string) => Locator.inside(enlarge(name), Locator.tag('img'))

const copy = (locator: Locator.Locator, index: number) =>
  Locator.make(`${locator.description} #${index}`, (root) =>
    locator.all(root).slice(index, index + 1),
  )

test('enlarges the sent image that the user clicks once the browser loads it', async () => {
  const fetched: Array<unknown> = []

  const images = SentImagesNoDeps.pipe(
    Component.provide(
      GetThreadAttachment.toLayer(
        Effect.succeed((args) =>
          Effect.sync(() => {
            fetched.push(args)

            return bytes.get(args.attachmentId) ?? new Blob()
          }),
        ),
      ),
    ),
  )

  const dialog = HtmlLocator.role('dialog', { name: second.name })
  const enlarged = HtmlLocator.role('img', { name: second.name })

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(images, { thread, attachments: [imageAttachment, second] })

    yield* play.expect(enlarge(second.name)).toBeDisabled()

    yield* play.fire(thumbnail(second.name), 'load')

    yield* play.expect(enlarge(imageAttachment.name)).toBeDisabled()

    yield* play.expect(dialog).toHaveCount(0)

    yield* play.click(enlarge(second.name))

    yield* play.expect(dialog).toHaveCount(1)

    yield* play.expect(enlarged).toHaveAttribute('alt', second.name)

    yield* play.expectMount(enlarged, PreviewImage({ file: bytes.get(second.id) ?? new Blob() }))

    yield* play.click(HtmlLocator.role('button', { name: 'Close image' }))

    yield* play.expect(dialog).toHaveCount(0)
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)

  expect(fetched).toEqual([
    { id: thread, attachmentId: imageAttachment.id },
    { id: thread, attachmentId: second.id },
  ])
})

test('names a sent image that cannot be read or decoded and offers no enlargement', async () => {
  const images = SentImagesNoDeps.pipe(
    Component.provide(
      GetThreadAttachment.toLayer(
        Effect.succeed(({ attachmentId }) =>
          attachmentId === imageAttachment.id
            ? Effect.fail(new WorkspaceError({ reason: 'NotFound' }))
            : Effect.succeed(bytes.get(attachmentId) ?? new Blob()),
        ),
      ),
    ),
  )

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(images, { thread, attachments: [imageAttachment, second] })

    yield* play.expect(enlarge(imageAttachment.name)).toHaveCount(0)

    yield* play.expect(Locator.text(imageAttachment.name)).toHaveCount(1)

    yield* play.fire(thumbnail(second.name), 'error')

    yield* play.expect(enlarge(second.name)).toHaveCount(0)

    yield* play.expect(Locator.text(second.name)).toHaveCount(1)
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)
})

test('waits for each copy of an image sent twice to load before offering its enlargement', async () => {
  const images = SentImagesNoDeps.pipe(
    Component.provide(
      GetThreadAttachment.toLayer(
        Effect.succeed(({ attachmentId }) => Effect.succeed(bytes.get(attachmentId) ?? new Blob())),
      ),
    ),
  )

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(images, {
      thread,
      attachments: [imageAttachment, imageAttachment],
    })

    yield* play.fire(copy(thumbnail(imageAttachment.name), 0), 'load')

    yield* play.expect(copy(enlarge(imageAttachment.name), 0)).toBeDisabled(false)

    yield* play.expect(copy(enlarge(imageAttachment.name), 1)).toBeDisabled()
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)
})

const chip = (failing: ReadonlySet<AttachmentId>) =>
  SentImageMentionNoDeps.pipe(
    Component.provide(
      GetThreadAttachment.toLayer(
        Effect.succeed(({ attachmentId }) =>
          failing.has(attachmentId)
            ? Effect.fail(new WorkspaceError({ reason: 'NotFound' }))
            : Effect.succeed(bytes.get(attachmentId) ?? new Blob()),
        ),
      ),
    ),
  )

test('shows the sent image inside its chip and keeps the name when the image cannot be shown', async () => {
  const image = Locator.tag('img')
  const name = Locator.text(second.name)
  const props = { thread, attachmentId: second.id, label: second.name }

  await Effect.gen(function* () {
    const shown = yield* HtmlPlay.make(chip(new Set()), props)

    yield* shown.expectMount(image, PreviewImage({ file: bytes.get(second.id) ?? new Blob() }))

    yield* shown.expect(name).toHaveCount(1)

    yield* shown.fire(image, 'error')

    yield* shown.expect(image).toHaveCount(0)

    yield* shown.expect(name).toHaveCount(1)

    const unread = yield* HtmlPlay.make(chip(new Set([second.id])), props)

    yield* unread.expect(image).toHaveCount(0)

    yield* unread.expect(name).toHaveCount(1)
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)
})
