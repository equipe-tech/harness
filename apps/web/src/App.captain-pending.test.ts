import { expect, test } from 'bun:test'

import type { AppointCaptain } from '@harness/contracts/captain'
import type { ThreadId } from '@harness/contracts/ids'
import type { Workspace, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer, Queue } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { TestClock } from 'effect/testing'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { run } from './app-play.test-utils.ts'
import { captain, edited, openApp, send, thread, transcript } from './App.captain.fixture.ts'
import { button } from './button-locator.fixture.ts'
import { live, unavailable } from './workspace-rpc.test-utils.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import { newChatEditor } from './workspace/components/NewChat.test-utils.ts'
import { blankNewChatDraft } from './workspace/new-chat-draft.ts'
import { loadNewChatDraft } from './workspace/saved-drafts.ts'

const group = { id: 'release', name: 'Release' }
const member = { ...thread, group, projectName: 'Storefront' }
const written = (text: string) => edited({ text, mentions: [] })
const alert = HtmlLocator.role('alert')

const plainDraft = { ...blankNewChatDraft, project: thread.project }

const plainEditor = (text: string) => newChatEditor(written(text).message, plainDraft, true)

const captainEditor = (text: string) =>
  newChatEditor(written(text).message, { ...plainDraft, captain: {} }, true)

const failedCaptain = Locator.text(/Could not start the captain of Storefront/u)

const pendingApp = Effect.gen(function* () {
  const requests = yield* Queue.unbounded<AppointCaptain>()
  const replies = new Map<string, Deferred.Deferred<ThreadId, WorkspaceError>>()

  const reply = Effect.fnUntraced(function* ({ text }: Pick<AppointCaptain, 'text'>) {
    const waiting = replies.get(text) ?? (yield* Deferred.make<ThreadId, WorkspaceError>())

    replies.set(text, waiting)

    return waiting
  })

  const play = yield* openApp(live<Workspace>({ threads: [member], preview: false }), (request) =>
    Queue.offer(requests, request).pipe(
      Effect.andThen(reply(request)),
      Effect.flatMap(Deferred.await),
    ),
  )

  yield* play.expect(transcript).toHaveText('The parser works.')

  const compose = Effect.fnUntraced(function* (text: string) {
    play.root.send({ _tag: 'OpenedCaptainChat', project: thread.project })

    yield* play.mounted(ChipEditor, written(text))

    yield* play.expect(send).toBeDisabled(false)
  })

  const submit = Effect.fnUntraced(function* (text: string) {
    yield* compose(text)

    yield* play.click(send)

    return yield* Queue.take(requests)
  })

  const lose = (text: string) =>
    Effect.flatMap(reply({ text }), (waiting) => Deferred.completeWith(waiting, unavailable()))

  const accept = (text: string) =>
    Effect.flatMap(reply({ text }), (waiting) => Deferred.succeed(waiting, captain.id))

  return { play, requests, compose, submit, lose, accept }
})

test('the reply of one captain leaves the stored request and the failure of the next one alone', () =>
  run(
    Effect.gen(function* () {
      const { play, submit, accept, lose } = yield* pendingApp

      yield* submit('Plan A')

      const second = yield* submit('Plan B')

      yield* accept('Plan A')

      yield* TestClock.adjust('500 millis')

      expect((yield* loadNewChatDraft)?.submitted).toMatchObject(second)

      yield* lose('Plan B')

      yield* play.expect(alert).toHaveText(/Could not start the chat/u)

      yield* play.expectMount(captainEditor('Plan B'))

      yield* play.expect(send).toBeDisabled(false)
    }).pipe(Effect.provide(KeyValueStore.layerMemory)),
  ))

test('a captain that fails late keeps the starting view of a group chat', () =>
  run(
    Effect.gen(function* () {
      const { play, submit, lose } = yield* pendingApp
      const pending = HtmlLocator.role('status', { name: 'Pending user message' })

      yield* submit('Plan A')

      play.root.send({ _tag: 'StartedChat', project: thread.project, group: group.id })

      yield* play.mounted(ChipEditor, written('Join the release'))

      yield* play.expect(send).toBeDisabled(false)

      yield* play.click(send)

      yield* play.expect(pending).toHaveText('Join the release')

      yield* lose('Plan A')

      yield* TestClock.adjust('1 second')

      yield* play.expect(pending).toHaveText('Join the release')

      yield* play.click(button('New chat'))

      yield* play.expectMount(captainEditor('Plan A'))

      yield* play.expect(alert).toHaveText(/Could not start the chat/u)
    }).pipe(Effect.provide(KeyValueStore.layerMemory)),
  ))

test('a captain that fails beside another draft is reported and opens once that draft is gone', () =>
  run(
    Effect.gen(function* () {
      const { play, requests, submit, lose } = yield* pendingApp
      const open = button('Open draft')
      const first = yield* submit('Plan A')

      yield* play.click(button('New chat'))

      yield* play.mounted(ChipEditor, written('Fix the docs'))

      yield* lose('Plan A')

      yield* play.expect(alert).toHaveText('Could not start the captain of Storefront: Plan A')

      yield* play.expectMount(plainEditor('Fix the docs'))

      yield* play.expect(open).toBeDisabled()

      yield* TestClock.adjust('500 millis')

      expect((yield* loadNewChatDraft)?.message.text).toBe('Fix the docs')

      yield* play.mounted(ChipEditor, written(''))

      yield* play.click(open)

      yield* play.expect(failedCaptain).toBeAbsent()

      yield* play.expectMount(captainEditor('Plan A'))

      yield* play.expect(alert).toHaveText(/Could not start the chat/u)

      yield* play.click(send)

      expect(yield* Queue.take(requests)).toEqual(first)
    }).pipe(Effect.provide(KeyValueStore.layerMemory)),
  ))

const full = Layer.effect(
  KeyValueStore.KeyValueStore,
  Effect.map(KeyValueStore.KeyValueStore, (store) => ({
    ...store,
    set: () =>
      Effect.fail(new KeyValueStore.KeyValueStoreError({ method: 'set', message: 'Full' })),
  })),
).pipe(Layer.provide(KeyValueStore.layerMemory))

test('a failed save warns beside the captain that is starting and not in a new chat', () =>
  run(
    Effect.gen(function* () {
      const { play, submit } = yield* pendingApp

      yield* submit('Plan A')

      yield* play.expect(alert).toHaveText(/^Draft not saved/u)

      yield* play.click(button('New chat'))

      yield* play.expectMount(plainEditor(''))

      yield* play.expect(alert).toBeAbsent()
    }).pipe(Effect.provide(full)),
  ))
