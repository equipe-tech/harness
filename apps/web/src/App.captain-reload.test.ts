import { expect, test } from 'bun:test'

import type { AppointCaptain } from '@harness/contracts/captain'
import { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, Workspace } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Stream } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { TestClock } from 'effect/testing'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { run } from './app-play.test-utils.ts'
import {
  captain,
  chart,
  edited,
  images,
  openApp,
  picture,
  send,
  shot,
  thread,
  transcript,
} from './App.captain.fixture.ts'
import { button } from './button-locator.fixture.ts'
import { live, unavailable } from './workspace-rpc.test-utils.ts'
import { ImageKey } from './workspace/attachment-draft.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import type { MessageDraft } from './workspace/message-draft.ts'
import { loadNewChatDraft } from './workspace/saved-drafts.ts'

const appointedAfter = (threads: ReadonlyArray<ThreadDetail>) => ({
  threads: [
    captain,
    ...threads.map((row) => (row.captain ? { ...row, captain: 'Former' as const } : row)),
  ],
  preview: false,
})

type Submission = {
  readonly message: MessageDraft
  readonly files?: ReadonlyArray<File>
  readonly threads?: ReadonlyArray<ThreadDetail>
  readonly reply: 'held' | 'lost'
}

const withoutReply = ({ message, files = [], threads = [thread], reply }: Submission) =>
  Effect.scoped(
    Effect.gen(function* () {
      const received = yield* Deferred.make<AppointCaptain>()
      const appointed = yield* Deferred.make<Workspace>()
      const lost = yield* Deferred.make<void>()

      const play = yield* openApp(
        live<Workspace>({ threads, preview: false }).pipe(
          Stream.merge(Stream.fromEffect(Deferred.await(appointed))),
        ),
        (request) =>
          Deferred.succeed(received, request).pipe(
            Effect.andThen(Deferred.await(lost)),
            Effect.andThen(unavailable()),
          ),
      )

      yield* play.expect(transcript).toHaveText('The parser works.')

      play.root.send({ _tag: 'OpenedCaptainChat', project: thread.project })

      yield* play.mounted(ChipEditor, edited(message))

      if (files.length > 0) {
        yield* play.change(HtmlLocator.label('Add attachment'), { files })
      }

      yield* play.expect(send).toBeDisabled(false)

      yield* play.click(send)

      const request = yield* Deferred.await(received)

      expect((yield* loadNewChatDraft)?.submitted).toMatchObject(request)

      yield* Deferred.succeed(appointed, appointedAfter(threads))

      if (reply === 'lost') {
        yield* Deferred.succeed(lost, undefined)

        yield* play.expect(HtmlLocator.role('alert')).toHaveText(/Could not start the chat/u)

        yield* TestClock.adjust('500 millis')
      }

      return request
    }),
  )

const replies = ['held', 'lost'] as const

const cases = [
  {
    name: 'text',
    message: { text: 'Plan the release', mentions: [] },
    files: [],
    names: [],
    submitted: { text: 'Plan the release' },
  },
  {
    name: 'only an image',
    message: { text: '', mentions: [] },
    files: [picture(chart.name)],
    names: [chart.name],
    submitted: { text: '', attachmentIds: [chart.id] },
  },
  {
    name: 'text, a file and images',
    message: {
      text: 'Match shot.png in @src/app.ts',
      mentions: [
        {
          start: 6,
          end: 14,
          target: { _tag: 'Image', key: ImageKey.make('pasted'), file: picture(shot.name) },
        },
        { start: 18, end: 29, target: { _tag: 'File', path: 'src/app.ts' } },
      ],
    },
    files: [picture(chart.name)],
    names: [shot.name, chart.name],
    submitted: {
      text: 'Match shot.png in @src/app.ts',
      attachmentIds: [shot.id, chart.id],
      mentions: [
        { start: 6, end: 14, target: { _tag: 'Image', attachmentId: shot.id } },
        { start: 18, end: 29, target: { _tag: 'File', path: 'src/app.ts' } },
      ],
    },
  },
] satisfies ReadonlyArray<{
  readonly name: string
  readonly message: MessageDraft
  readonly files: ReadonlyArray<File>
  readonly names: ReadonlyArray<string>
  readonly submitted: Partial<AppointCaptain>
}>

test.each(replies.flatMap((reply) => cases.map((submission) => ({ ...submission, reply }))))(
  'a captain request with $name repeats exactly after a reload with its reply $reply',
  ({ message, files, names, submitted, reply }) =>
    run(
      Effect.gen(function* () {
        const first = yield* withoutReply({ message, files, reply })

        expect(first).toMatchObject(submitted)

        const repeated = yield* Deferred.make<AppointCaptain>()
        const accepted = yield* Deferred.make<ThreadId>()

        const play = yield* openApp(live(appointedAfter([thread])), (request) =>
          Deferred.succeed(repeated, request).pipe(Effect.andThen(Deferred.await(accepted))),
        )

        yield* play.click(button('New chat'))

        yield* play.expect(images).toHaveCount(names.length)

        for (const name of names) {
          yield* play.expect(Locator.inside(images, Locator.text(name))).toExist()
        }

        yield* play.click(send)

        yield* play.expect(HtmlLocator.role('alert')).toBeAbsent()

        expect(yield* Deferred.await(repeated)).toEqual(first)

        yield* Deferred.succeed(accepted, captain.id)

        yield* play.expect(transcript).toHaveText(/The plan is ready/u)

        yield* TestClock.adjust('500 millis')

        expect(yield* loadNewChatDraft).toBeNull()
      }).pipe(Effect.provide(KeyValueStore.layerMemory)),
    ),
)

test.each(replies)(
  'a reload with the reply %s keeps naming the captain that the first request replaced',
  (reply) =>
    run(
      Effect.gen(function* () {
        const previous = {
          ...captain,
          id: ThreadId.make('previous'),
          title: 'Plan the last release',
        }

        const threads = [previous, thread]
        const message = { text: 'Plan the release', mentions: [] }
        const first = yield* withoutReply({ message, threads, reply })
        const repeated = yield* Deferred.make<AppointCaptain>()

        expect(first.replaces).toBe(previous.id)

        const play = yield* openApp(live(appointedAfter(threads)), (request) =>
          Deferred.succeed(repeated, request).pipe(Effect.as(captain.id)),
        )

        yield* play.click(button('New chat'))

        yield* play.click(send)

        yield* play.expect(HtmlLocator.role('alert')).toBeAbsent()

        expect(yield* Deferred.await(repeated)).toEqual(first)
      }).pipe(Effect.provide(KeyValueStore.layerMemory)),
    ),
)

test('changing only the text of a restored captain draft keeps its image after another reload', () =>
  run(
    Effect.gen(function* () {
      const files = [picture(chart.name)]
      const later = live(appointedAfter([thread]))

      yield* withoutReply({ message: { text: 'Match this', mentions: [] }, files, reply: 'lost' })

      yield* Effect.scoped(
        Effect.gen(function* () {
          const play = yield* openApp(later, () => Effect.never)

          yield* play.click(button('New chat'))

          yield* play.mounted(ChipEditor, edited({ text: 'Match this chart', mentions: [] }))

          yield* TestClock.adjust('500 millis')
        }),
      )

      const play = yield* openApp(later, () => Effect.never)

      yield* play.click(button('New chat'))

      yield* play.expect(images).toHaveText(chart.name)

      expect(yield* loadNewChatDraft).toMatchObject({
        message: { text: 'Match this chart' },
        submitted: null,
      })
    }).pipe(Effect.provide(KeyValueStore.layerMemory)),
  ))

test('replacing a restored image with text never replaces the captain that the lost reply created', () =>
  run(
    Effect.gen(function* () {
      const message = { text: 'Plan the next release', mentions: [] }
      const second = yield* Deferred.make<AppointCaptain>()

      yield* withoutReply({
        message: { text: '', mentions: [] },
        files: [picture(chart.name)],
        reply: 'lost',
      })

      const play = yield* openApp(live(appointedAfter([thread])), (request) =>
        Deferred.succeed(second, request).pipe(Effect.as(captain.id)),
      )

      yield* play.click(button('New chat'))

      yield* play.click(button('Remove chart.png'))

      yield* play.expect(images).toHaveCount(0)

      yield* play.mounted(ChipEditor, edited(message))

      yield* play.click(send)

      yield* play.expect(HtmlLocator.role('alert')).toHaveText(/captain of this project changed/u)

      expect(yield* Deferred.isDone(second)).toBe(false)

      yield* TestClock.adjust('500 millis')

      const saved = yield* loadNewChatDraft

      expect(saved).toMatchObject({ message, images: [], captain: { replaces: captain.id } })
    }).pipe(Effect.provide(KeyValueStore.layerMemory)),
  ))
