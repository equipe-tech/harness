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

const served = (failing: ReadonlySet<AttachmentId>) =>
  GetThreadAttachment.toLayer(
    Effect.succeed(({ attachmentId }) =>
      failing.has(attachmentId)
        ? Effect.fail(new WorkspaceError({ reason: 'NotFound' }))
        : Effect.succeed(bytes.get(attachmentId) ?? new Blob()),
    ),
  )

test('names a sent image that cannot be read or decoded and offers no enlargement', async () => {
  const images = SentImagesNoDeps.pipe(Component.provide(served(new Set([imageAttachment.id]))))

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(images, { thread, attachments: [imageAttachment, second] })

    yield* play.expect(enlarge(imageAttachment.name)).toHaveCount(0)

    yield* play.expect(Locator.text(imageAttachment.name)).toHaveCount(1)

    yield* play.fire(thumbnail(second.name), 'error')

    yield* play.expect(enlarge(second.name)).toHaveCount(0)

    yield* play.expect(Locator.text(second.name)).toHaveCount(1)
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)
})

const chip = (failing: ReadonlySet<AttachmentId>) =>
  SentImageMentionNoDeps.pipe(Component.provide(served(failing)))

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

test('shows the last four images an agent viewed and reads each from its tool result', async () => {
  const fetched: Array<number> = []

  const images = SentImagesNoDeps.pipe(
    Component.provide(
      GetThreadAttachment.toLayer(
        Effect.succeed((args) =>
          Effect.sync(() => {
            fetched.push(args.sequence ?? 0)

            return new Blob([args.attachmentId], { type: 'image/png' })
          }),
        ),
      ),
    ),
  )

  const attachments = ['a', 'b', 'c', 'd', 'e', 'f'].map((letter, index) => ({
    ...imageAttachment,
    id: AttachmentId.make(letter.repeat(64)),
    name: `${letter}.png`,
    sequence: index + 10,
  }))

  const thumbnails = HtmlLocator.role('button', { name: /^Enlarge/u })
  const more = HtmlLocator.role('button', { name: 'Show 2 more images' })

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(images, { thread, attachments, compact: true })

    yield* play.expect(thumbnails).toHaveCount(4)

    yield* play.expect(enlarge('b.png')).toHaveCount(0)

    expect(fetched.toSorted((left, right) => left - right)).toEqual([12, 13, 14, 15])

    yield* play.click(more)

    yield* play.expect(thumbnails).toHaveCount(6)

    yield* play.expect(more).toHaveCount(0)
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)

  expect(fetched.toSorted((left, right) => left - right)).toEqual([10, 11, 12, 13, 14, 15])
})

test('keeps the opened image when newer ones arrive and reads a repeated image by its result', async () => {
  const images = SentImagesNoDeps.pipe(
    Component.provide(
      GetThreadAttachment.toLayer(
        Effect.succeed((args) =>
          args.sequence === 14
            ? Effect.fail(new WorkspaceError({ reason: 'NotFound' }))
            : Effect.succeed(new Blob([args.attachmentId], { type: 'image/png' })),
        ),
      ),
    ),
  )

  const attachments = ['a', 'b', 'c', 'd', 'a'].map((letter, index) => ({
    ...imageAttachment,
    id: AttachmentId.make(letter.repeat(64)),
    name: `${letter}${index}.png`,
    sequence: index + 10,
  }))

  const dialog = HtmlLocator.role('dialog', { name: 'a0.png' })
  const props = { thread, attachments: attachments.slice(0, 4), compact: true }

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(images, props)

    yield* play.fire(thumbnail('a0.png'), 'load')

    yield* play.click(enlarge('a0.png'))

    yield* play.expect(dialog).toHaveCount(1)

    yield* Effect.sync(() => play.root.setProps({ ...props, attachments }))

    yield* TestHost.settle

    yield* play.expect(enlarge('a0.png')).toHaveCount(0)

    yield* play.expect(dialog).toHaveCount(1)

    yield* play.expect(enlarge('a4.png')).toHaveCount(0)
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)
})
