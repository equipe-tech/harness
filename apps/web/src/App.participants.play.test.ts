import { expect, test } from 'bun:test'

import type { ThreadId } from '@harness/contracts/ids'
import type { ShareParticipantAnswer } from '@harness/contracts/participants'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer, Stream, SubscriptionRef } from 'effect'
import type { Scope } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { TestClock } from 'effect/testing'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { run as runPlay } from './app-play.test-utils.ts'
import { threadDetail } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { App } from './App.ts'
import { button } from './button-locator.fixture.ts'
import {
  directedMessage,
  firstInput,
  host,
  hostId,
  participantView,
  reviewer,
  reviewerId,
  tester,
} from './participants.fixture.ts'
import {
  live,
  unavailable,
  workspaceHttp,
  workspaceProtocol,
  workspaceRequests,
} from './workspace-rpc.test-utils.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { loadParticipantDrafts } from './workspace/saved-participant-drafts.ts'
import { ParticipantWatch } from './workspace/services/ParticipantWatch.ts'
import { workspaceWatches } from './workspace/services/WorkspaceClient.ts'

const requests = workspaceRequests(
  'GetThreadAlertPreviews',
  'GetThreadRules',
  'GetProviderUsage',
  'GetNewChat',
  'ListSkills',
  'MarkThreadRead',
  'ShareParticipantAnswer',
  'UnarchiveThread',
)

const views = new Map([
  [
    hostId,
    participantView({
      messages: [directedMessage({ state: 'Completed', answer: 'The diff is correct.' })],
    }),
  ],
  [reviewerId, participantView({ conversation: reviewerId, participants: [], origin: hostId })],
])

const server = (threads: ReadonlyArray<ThreadSummary>, slow = false) =>
  Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore
    const listed = yield* SubscriptionRef.make(threads)
    const restored = yield* Deferred.make<void>()
    const loaded = yield* Deferred.make<void>()
    const shared: Array<ShareParticipantAnswer> = []
    const watched: Array<ThreadId> = []
    const follows: Array<'Roster' | 'Messages'> = []

    const http = workspaceHttp(requests).pipe(
      Layer.provide(
        requests.toLayer({
          GetThreadAlertPreviews: ({ keys }) =>
            Effect.succeed(keys.map((key) => ({ ...key, text: null }))),
          GetThreadRules: () =>
            Effect.succeed({ inactivityDays: null, merged: false, coordination: true }),
          GetProviderUsage: () => Effect.succeed({ accounts: [] }),
          GetNewChat: unavailable,
          ListSkills: () => Effect.succeed([]),
          MarkThreadRead: () => Effect.void,
          UnarchiveThread: () => Effect.as(Deferred.await(restored), 1),
          ShareParticipantAnswer: (request) =>
            Effect.sync(() => {
              shared.push(request)
            }),
        }),
      ),
    )

    const watches = workspaceWatches(
      workspaceProtocol(
        Stream.map(SubscriptionRef.changes(listed), (current) => ({
          preview: false,
          threads: current,
        })),
        (id) => live(threadDetail(threads.find((thread) => thread.id === id) ?? host)),
      ),
      { token: () => undefined, lock: () => undefined },
    )

    const participants = Layer.succeed(ParticipantWatch, (conversation, { rosterOnly } = {}) => {
      watched.push(conversation)

      follows.push(rosterOnly ? 'Roster' : 'Messages')

      const view = views.get(conversation) ?? participantView({ conversation, participants: [] })

      return rosterOnly
        ? live({ ...view, messages: [], rosterOnly: true as const })
        : Stream.fromEffect(Deferred.await(loaded)).pipe(Stream.flatMap(() => live(view)))
    })

    const app = App.pipe(
      Component.provide(
        Layer.mergeAll(
          http,
          watches,
          participants,
          RememberThread.toLayer(() => Effect.void),
          Layer.succeed(KeyValueStore.KeyValueStore, store),
        ),
      ),
    )

    if (!slow) {
      yield* Deferred.succeed(loaded, undefined)
    }

    return { app, follows, listed, loaded, restored, shared, watched }
  })

const run = <A, E>(
  effect: Effect.Effect<A, E, Scope.Scope | TestHost.TestHost | KeyValueStore.KeyValueStore>,
) => runPlay(Effect.provide(effect, KeyValueStore.layerMemory))

const opener = button('Participants, 1')
const field = HtmlLocator.label('Message Reviewer')
const typed = Locator.and(HtmlLocator.role('textbox'), field)
const heading = HtmlLocator.role('heading', { name: 'Participants' })
const close = button('Close the environment panel')

test('messages load only while the dock shows them, and the roster never leaves', () =>
  run(
    Effect.gen(function* () {
      const { app, follows, loaded } = yield* server([host, reviewer], true)
      const play = yield* HtmlPlay.make(app, { selected: hostId })
      const answer = button('Share with Ship exports')

      yield* play.expect(opener).toExist()

      expect(follows).toEqual(['Roster'])

      yield* play.click(opener)

      expect(follows).toEqual(['Roster', 'Messages'])

      yield* play.expect(heading).toBeFocused()

      yield* play.expect(HtmlLocator.role('progressbar', { name: 'Loading messages' })).toExist()

      yield* Deferred.succeed(loaded, undefined)

      yield* play.expect(answer).toExist()

      yield* play.expect(heading).toBeFocused()

      play.root.send(AppMessage.OpenedSettings())

      yield* TestHost.settle

      play.root.send(AppMessage.ClosedSettings())

      yield* play.expect(answer).toExist()

      yield* play.click(close)

      yield* play.expect(opener).toBeFocused()

      expect(follows).toEqual(['Roster', 'Messages', 'Roster', 'Messages', 'Roster'])
    }),
  ))

test('a dock whose conversation was deleted elsewhere never becomes the dock of the next one', () =>
  run(
    Effect.gen(function* () {
      const { app, listed } = yield* server([host, tester])
      const play = yield* HtmlPlay.make(app, { selected: hostId })
      const add = button('Add participant')

      yield* play.click(opener)

      yield* SubscriptionRef.set(listed, [tester])

      yield* play.expect(heading).toBeAbsent()

      yield* play.expect(close).toBeAbsent()

      yield* play.expect(add).toHaveAttribute('aria-expanded', 'false')

      yield* play.click(add)

      yield* play.expect(HtmlLocator.label('Participant name')).toExist()

      yield* play.click(close)

      yield* play.expect(add).toBeFocused()
    }),
  ))

test('a draft survives a reload and a visit to the participant', () =>
  run(
    Effect.gen(function* () {
      const { app } = yield* server([host, reviewer])

      yield* Effect.scoped(
        Effect.gen(function* () {
          const play = yield* HtmlPlay.make(app, { selected: hostId })

          yield* play.click(opener)

          yield* play.type(typed, 'Half written')

          yield* TestClock.adjust('5 seconds')
        }),
      )

      const initialParticipantDrafts = yield* loadParticipantDrafts
      const play = yield* HtmlPlay.make(app, { selected: hostId, initialParticipantDrafts })

      yield* play.click(opener)

      yield* play.expect(typed).toHaveValue('Half written')

      yield* play.click(button('Open Reviewer'))

      yield* play.expect(typed).toBeAbsent()

      yield* play.click(button('Back to Ship exports'))

      yield* play.expect(typed).toHaveValue('Half written')
    }),
  ))

test('participants return when the server confirms an unarchive, however late', () =>
  run(
    Effect.gen(function* () {
      const { app, listed, restored, watched } = yield* server([
        { ...host, archivedAt: 5 },
        reviewer,
      ])

      const play = yield* HtmlPlay.make(app, { selected: hostId })

      yield* play.click(button('Thread options'))

      yield* play.click(HtmlLocator.role('menuitem', { name: 'Unarchive' }))

      yield* TestClock.adjust('5 seconds')

      expect(watched).toEqual([])

      yield* SubscriptionRef.set(listed, [host, reviewer])

      yield* Deferred.succeed(restored, undefined)

      yield* play.expect(opener).toExist()

      expect(watched).toEqual([hostId])
    }),
  ))

test('sharing sends only the identity of the answer and says that it was shared', () =>
  run(
    Effect.gen(function* () {
      const { app, shared } = yield* server([host, reviewer])
      const play = yield* HtmlPlay.make(app, { selected: hostId })

      yield* play.click(opener)

      yield* play.click(button('Share with Ship exports'))

      yield* play
        .expect(button('Shared with Ship exports'))
        .toHaveAttribute('aria-disabled', 'true')

      expect(shared).toEqual([
        { conversation: hostId, participant: reviewerId, inputId: firstInput },
      ])
    }),
  ))
