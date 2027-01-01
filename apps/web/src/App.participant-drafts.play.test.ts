import { expect, test } from 'bun:test'

import { Deferred, Effect, Layer, Stream } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { TestClock } from 'effect/testing'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { run } from './app-play.test-utils.ts'
import { edited, threadDetail } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { App } from './App.ts'
import { button } from './button-locator.fixture.ts'
import { host, hostId, participantView, reviewer } from './participants.fixture.ts'
import { answered, parentId, parentThread, sideChatServer } from './side-chats.test-utils.ts'
import {
  live,
  unavailable,
  workspaceHttp,
  workspaceProtocol,
  workspaceRequests,
} from './workspace-rpc.test-utils.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { loadSavedDrafts } from './workspace/saved-drafts.ts'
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
  'GetThreadDeletion',
  'DeleteThread',
)

const http = workspaceHttp(requests).pipe(
  Layer.provide(
    requests.toLayer({
      GetThreadAlertPreviews: () => Effect.succeed([]),
      GetThreadRules: () =>
        Effect.succeed({ inactivityDays: null, merged: false, coordination: true }),
      GetProviderUsage: () => Effect.succeed({ accounts: [] }),
      GetNewChat: unavailable,
      ListSkills: () => Effect.succeed([]),
      MarkThreadRead: () => Effect.void,
      GetThreadDeletion: () => Effect.succeed({ revision: 'one', workers: 0, worktree: null }),
      DeleteThread: () => Effect.succeed({ _tag: 'None' as const }),
    }),
  ),
)

const watches = workspaceWatches(
  workspaceProtocol(live({ preview: false, threads: [host, reviewer] }), (id) =>
    live(threadDetail(id === hostId ? host : reviewer)),
  ),
  { token: () => undefined, lock: () => undefined },
)

const openTab = Effect.gen(function* () {
  const store = yield* KeyValueStore.KeyValueStore

  return yield* HtmlPlay.make(
    App.pipe(
      Component.provide(
        Layer.mergeAll(
          http,
          watches,
          Layer.succeed(ParticipantWatch, (conversation) =>
            conversation === hostId ? live(participantView()) : Stream.never,
          ),
          RememberThread.toLayer(() => Effect.void),
          Layer.succeed(KeyValueStore.KeyValueStore, store),
        ),
      ),
    ),
    { selected: hostId },
  )
})

const storedText = Effect.gen(function* () {
  const store = yield* KeyValueStore.KeyValueStore
  const keys = yield* store.keys
  const values = yield* Effect.forEach(keys, (key) => store.get(key))

  return values.join()
})

const field = Locator.and(HtmlLocator.role('textbox'), HtmlLocator.label('Message Reviewer'))

const dialog = HtmlLocator.role('alertdialog', { name: 'Delete this thread?' })

test.each([
  ['a draft that another tab saved', '5 seconds', true],
  ['an autosave that another tab has pending', '100 millis', false],
] as const)('deleting a conversation leaves nothing of %s', (_name, typedFor, stored) =>
  run(
    Effect.gen(function* () {
      const deleting = yield* openTab
      const typing = yield* openTab

      yield* typing.click(button('Participants, 1'))

      yield* typing.type(field, 'Private')

      yield* TestClock.adjust(typedFor)

      expect((yield* storedText).includes('Private')).toBe(stored)

      yield* deleting.click(button('Thread options'))

      yield* deleting.click(HtmlLocator.role('menuitem', { name: 'Delete' }))

      yield* deleting.click(Locator.inside(dialog, button('Delete thread')))

      yield* TestClock.adjust('5 seconds')

      expect(yield* storedText).not.toContain('Private')
    }).pipe(Effect.provide(KeyValueStore.layerMemory)),
  ),
)

test('a side chat discarded after a lost reply still keeps participant drafts once it opens as a thread', () =>
  run(
    Effect.gen(function* () {
      const reply = yield* Deferred.make<'Lose'>()
      const store = yield* KeyValueStore.KeyValueStore

      const server = yield* sideChatServer([parentThread], { starts: () => Deferred.await(reply) })

      const play = yield* HtmlPlay.make(
        server.app(Layer.succeed(KeyValueStore.KeyValueStore, store)),
        { selected: parentId },
      )

      const main = HtmlLocator.role('main')
      const editor = Locator.inside(main, HtmlLocator.role('textbox', { name: 'Message draft' }))

      yield* play.mounted(editor, ChipEditor, edited('/btw Why half to even?'))

      yield* play.click(Locator.inside(main, button('Send message')))

      yield* server.connect(false)

      yield* TestHost.settle

      yield* Deferred.succeed(reply, 'Lose')

      yield* TestHost.settle

      const [start] = server.received

      if (start?._tag !== 'Start') {
        throw new Error('The side chat never started')
      }

      const { id } = start.request

      expect((yield* loadSavedDrafts).map(({ thread }) => thread)).toEqual([id])

      yield* play.click(button('Discard side chat'))

      yield* TestClock.adjust('1 second')

      expect(yield* loadSavedDrafts).toEqual([])

      expect(play.root.model()?.drafts[id]).toBeUndefined()

      yield* server.edit(id, (thread) => answered(thread, 'Banks round that way.'))

      yield* server.connect(true)

      yield* TestClock.adjust('5 seconds')

      yield* play.click(button('Why half to even?, Done'))

      yield* play.click(button('Open as thread'))

      yield* play.expect(main).toHaveText(/Banks round that way/u)

      expect(play.root.model()?.selected).toBe(id)

      play.root.send(AppMessage.EditedParticipantText({ conversation: id, text: 'Keep this' }))

      yield* TestHost.settle

      yield* TestClock.adjust('1 second')

      expect(play.root.model()?.participants.unsaved).toEqual([])

      expect(server.received.map(({ _tag }) => _tag)).toEqual(['Start', 'Change'])

      expect(yield* loadParticipantDrafts).toEqual([
        { conversation: id, text: 'Keep this', target: null, form: null, outgoing: null },
      ])
    }).pipe(Effect.provide(KeyValueStore.layerMemory)),
  ))
