import { expect, test } from 'bun:test'

import { ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { StartSideChat } from '@harness/contracts/side-chat'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { TestClock } from 'effect/testing'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { edited } from './app-scene.test-utils.ts'
import { defaultPreferences } from './settings/preferences.ts'
import {
  answered,
  otherId,
  otherThread,
  parentId,
  parentRun,
  parentThread,
  sideChatServer,
  unanswered,
} from './side-chats.test-utils.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import { loadSavedDrafts } from './workspace/saved-drafts.ts'

const parentChat = HtmlLocator.role('main')
const parentField = HtmlLocator.role('textbox', { name: 'Message draft' })
const namedButton = (name: string | RegExp) => HtmlLocator.role('button', { name })
const sideField = HtmlLocator.role('textbox', { name: 'Side chat message' })
const sideChat = HtmlLocator.role('region', { name: 'Side chat conversation' })
const send = Locator.inside(parentChat, namedButton('Send message'))
const pending = HtmlLocator.role('status', { name: 'Pending user message' })
const openedPanel = namedButton('Open the environment panel')
const sideTab = namedButton(/^Side chats/u)

const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    Effect.Services<ReturnType<typeof opened>> | KeyValueStore.KeyValueStore
  >,
) =>
  effect.pipe(
    Effect.scoped,
    Effect.provide([
      TestHost.layer().pipe(Layer.provideMerge(TestClock.layer())),
      KeyValueStore.layerMemory,
    ]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const opened = (
  threads: ReadonlyArray<ThreadDetail>,
  answers?: Parameters<typeof sideChatServer>[1],
  selected: ThreadId = parentId,
) =>
  Effect.gen(function* () {
    const store = Layer.succeed(KeyValueStore.KeyValueStore, yield* KeyValueStore.KeyValueStore)
    const server = yield* sideChatServer(threads, answers)
    const play = yield* HtmlPlay.make(server.app(store), { selected })

    yield* play.expect(parentField).toExist()

    return { ...server, play, store }
  })

const listed = (changes: Partial<ThreadDetail> = {}): ThreadDetail => ({
  ...parentThread,
  id: ThreadId.make('side'),
  title: 'Why half to even?',
  coordinator: parentId,
  sideChat: { access: 'ReadOnly' },
  timeline: [],
  ...changes,
})

test('asks beside a running thread at once and leaves the run and the draft of the parent alone', () =>
  run(
    Effect.gen(function* () {
      const reply = yield* Deferred.make<'Reply'>()

      const { play, edit, received } = yield* opened([parentThread], {
        starts: () => Deferred.await(reply),
      })

      yield* play.mounted(Locator.inside(parentChat, parentField), ChipEditor, edited('/btw'))

      yield* play.mounted(
        Locator.inside(parentChat, parentField),
        ChipEditor,
        edited('/btw /btw\n  Why half to even?\n    And who asked?'),
      )

      yield* play.expect(Locator.inside(parentChat, namedButton('Stop run'))).toBeAbsent()

      yield* play.click(send)

      yield* play.expect(Locator.inside(sideChat, pending)).toHaveText(/Why half to even/u)

      yield* play.expect(Locator.inside(parentChat, pending)).toBeAbsent()

      const [request] = received

      expect(request).toMatchObject({
        _tag: 'Start',
        request: {
          parent: parentId,
          text: '  Why half to even?\n    And who asked?',
          access: 'ReadOnly',
          model: 'gpt-6.2-sol',
          thinking: 'medium',
          speed: 'standard',
        },
      })

      yield* Deferred.succeed(reply, 'Reply')

      yield* play.expect(namedButton('Open as thread')).toBeDisabled()

      yield* play
        .expect(Locator.and(namedButton('Delete side chat'), Locator.not(Locator.attr('disabled'))))
        .toExist()

      const allow = Locator.and(namedButton('Allow changes'), Locator.not(Locator.attr('disabled')))

      yield* play.expect(allow).toHaveAttribute('aria-disabled', 'true')

      yield* play.expect(allow).toHaveAttribute('aria-describedby', 'side-chat-access-reason')

      yield* play
        .expect(Locator.attr('id', 'side-chat-access-reason'))
        .toHaveText('Stop the run to change access.')

      yield* play.click(allow)

      yield* play.expect(HtmlLocator.role('alert')).toHaveText('Stop the run to change access.')

      const id = request?._tag === 'Start' ? request.request.id : parentId

      yield* edit(id, (thread) => answered(thread, 'Banks round that way.'))

      yield* play.expect(sideChat).toHaveText(/Banks round that way/u)

      yield* play.expect(Locator.inside(sideChat, pending)).toBeAbsent()

      yield* play.expect(Locator.inside(parentChat, namedButton('Stop run'))).toExist()

      yield* play.click(Locator.and(allow, Locator.not(Locator.attr('aria-disabled'))))

      yield* play.expect(namedButton('Make read-only')).toExist()

      expect(received.map(({ _tag }) => _tag)).toEqual(['Start', 'Change'])
    }),
  ))

test('a second Enter after the question never continues the stopped run of the parent', () =>
  run(
    Effect.gen(function* () {
      const { runId: _run, ...ended } = parentThread

      const { play, received } = yield* opened(
        [{ ...ended, status: 'Failed', stopSequence: 2 }, otherThread],
        { starts: () => Effect.never },
      )

      const field = Locator.inside(parentChat, parentField)

      yield* play.mounted(field, ChipEditor, edited('/btw Why?'))

      yield* Effect.all([play.keydown(field, 'Enter'), play.keydown(field, 'Enter')], {
        concurrency: 'unbounded',
      })

      yield* play.expect(sideField).toExist()

      yield* play.expect(Locator.inside(parentChat, namedButton('Continue run'))).toExist()

      expect(received.map(({ _tag }) => _tag)).toEqual(['Start'])
    }),
  ))

test('sends a start that a dropped connection lost once more, with the same ids', () =>
  run(
    Effect.gen(function* () {
      const reply = yield* Deferred.make<'Down'>()

      const replies = [Deferred.await(reply), Effect.succeed('Reply' as const)]

      const { play, connect, received } = yield* opened([parentThread], {
        starts: () => replies.shift() ?? Effect.succeed('Refuse'),
      })

      yield* play.mounted(
        Locator.inside(parentChat, parentField),
        ChipEditor,
        edited('/btw Why half to even?'),
      )

      yield* play.click(send)

      yield* connect(false)

      yield* TestHost.settle

      yield* Deferred.succeed(reply, 'Down')

      yield* TestHost.settle

      expect(received).toHaveLength(1)

      yield* connect(true)

      yield* TestClock.adjust('5 seconds')

      yield* play.expect(namedButton('Stop side chat')).toExist()

      expect(received).toHaveLength(2)

      expect(received[1]).toEqual(received[0])
    }),
  ))

test('restores a lost start after a reload and sends it with the same ids only on Retry', () =>
  run(
    Effect.gen(function* () {
      const starts: Array<StartSideChat> = []

      const first = yield* Effect.scoped(
        Effect.gen(function* () {
          const { play, received } = yield* opened([parentThread], {
            starts: (request) => {
              starts.push(request)

              return Effect.succeed('Refuse')
            },
          })

          yield* play.mounted(
            Locator.inside(parentChat, parentField),
            ChipEditor,
            edited('/side Why half to even?'),
          )

          yield* play.click(send)

          yield* play
            .expect(
              Locator.inside(
                HtmlLocator.role('region', { name: 'Side chats' }),
                HtmlLocator.role('alert'),
              ),
            )
            .toHaveText('This message could not be accepted.')

          return received.length
        }),
      )

      expect(first).toBe(1)

      yield* Effect.scoped(
        Effect.gen(function* () {
          const { play } = yield* opened([parentThread], {
            starts: (request) => {
              starts.push(request)

              return Effect.succeed('Down')
            },
          })

          yield* play.mounted(
            Locator.inside(parentChat, parentField),
            ChipEditor,
            edited('/side Who asked?'),
          )

          yield* play.click(send)

          yield* play.expect(namedButton('Retry pending message')).toExist()

          yield* TestClock.adjust('5 seconds')

          yield* play.expect(Locator.inside(sideChat, pending)).toHaveText('Who asked?')

          expect(starts).toHaveLength(2)
        }),
      )

      const initialDrafts = (yield* loadSavedDrafts).filter(({ pending: held }) => held)

      expect(initialDrafts).toHaveLength(1)

      const server = yield* sideChatServer([parentThread])
      const sent = starts.slice(1).map((request) => ({ _tag: 'Start', request }))

      const reloaded = Effect.gen(function* () {
        const play = yield* HtmlPlay.make(server.app(), { selected: parentId, initialDrafts })

        yield* play.click(openedPanel)

        yield* play.click(sideTab)

        yield* TestClock.adjust('5 seconds')

        return play
      })

      yield* Effect.scoped(
        Effect.gen(function* () {
          const play = yield* reloaded

          yield* play.click(namedButton('New side chat, Idle'))

          yield* play.expect(Locator.inside(sideChat, pending)).toHaveText('Who asked?')

          expect(server.received).toEqual([])

          yield* play.click(namedButton('Retry pending message'))

          yield* play.expect(namedButton('Stop side chat')).toExist()

          expect(server.received).toMatchObject(sent)
        }),
      )

      const play = yield* reloaded

      yield* play.click(namedButton(/^Who asked\?/u))

      yield* play.expect(sideChat).toHaveText(/^Who asked\?/u)

      yield* play.expect(namedButton('Retry pending message')).toBeAbsent()

      expect(server.received).toMatchObject(sent)
    }),
  ))

test('a listed side chat keeps its question until the server has it, and retries the same start', () =>
  run(
    Effect.gen(function* () {
      const prepared = yield* Deferred.make<void>()
      const outcomes = ['Refuse' as const, 'Down' as const]

      const { play, received } = yield* opened([parentThread], {
        prepares: Deferred.await(prepared),
        starts: () => Effect.sync(() => outcomes.shift() ?? 'Refuse'),
      })

      yield* play.mounted(
        Locator.inside(parentChat, parentField),
        ChipEditor,
        edited('/btw Why half to even?'),
      )

      yield* play.click(send)

      const title = HtmlLocator.role('heading', { name: 'New side chat' })

      yield* play.expect(namedButton('Delete side chat')).toBeDisabled()

      yield* play.expect(title).toExist()

      yield* play.expect(sideTab).toHaveText('Chats1')

      yield* play.expect(Locator.inside(sideChat, pending)).toHaveText('Why half to even?')

      yield* play.expect(namedButton('Open as thread')).toBeDisabled()

      yield* play.expect(namedButton('Allow changes')).toBeDisabled()

      yield* Deferred.succeed(prepared, undefined)

      const panel = HtmlLocator.role('region', { name: 'Side chats' })

      yield* play
        .expect(Locator.inside(panel, HtmlLocator.role('alert')))
        .toHaveText('This message could not be accepted.')

      yield* play.expect(title).toExist()

      yield* play.expect(sideTab).toHaveText('Chats1')

      yield* play.click(Locator.inside(panel, namedButton('Send message')))

      yield* play.expect(namedButton('Retry pending message')).toExist()

      expect(received).toHaveLength(2)

      expect(received[1]).toEqual(received[0])

      const initialDrafts = yield* loadSavedDrafts
      const [first] = received

      if (first?._tag !== 'Start') {
        throw new Error('Expected a start')
      }

      const server = yield* sideChatServer([parentThread, unanswered(first.request)])

      const reloaded = yield* HtmlPlay.make(server.app(), { selected: parentId, initialDrafts })

      yield* reloaded.click(openedPanel)

      yield* reloaded.click(sideTab)

      yield* reloaded.click(namedButton('Untitled thread, Idle'))

      yield* TestClock.adjust('5 seconds')

      yield* reloaded.expect(Locator.inside(sideChat, pending)).toHaveText('Why half to even?')

      expect(server.received).toEqual([])

      yield* reloaded.click(namedButton('Retry pending message'))

      yield* reloaded.expect(namedButton('Stop side chat')).toExist()

      yield* reloaded.expect(pending).toBeAbsent()

      yield* reloaded.expect(HtmlLocator.role('heading', { name: 'Why half to even?' })).toExist()

      yield* reloaded.expect(sideTab).toHaveText('Chats1')

      expect(server.received).toEqual([first])
    }),
  ))

test('a start whose reply was lost settles on the chat that the server lists', () =>
  run(
    Effect.gen(function* () {
      const { play, received } = yield* opened([parentThread], {
        starts: () => Effect.succeed('Lose'),
      })

      yield* play.mounted(
        Locator.inside(parentChat, parentField),
        ChipEditor,
        edited('/btw Why half to even?'),
      )

      yield* play.click(send)

      yield* play.expect(sideChat).toHaveText(/Why half to even/u)

      yield* play.expect(pending).toBeAbsent()

      yield* play.expect(HtmlLocator.role('alert')).toBeAbsent()

      expect(received).toHaveLength(1)

      expect(yield* loadSavedDrafts).toEqual([])
    }),
  ))

test('a refused finish keeps the side chat on screen, and a confirmed deletion closes it at once', () =>
  run(
    Effect.gen(function* () {
      const chat = listed({ status: 'Idle' })

      const { play } = yield* opened(
        [parentThread, chat],
        {
          changes: Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
          deletes: () => Effect.never,
        },
        chat.id,
      )

      yield* play.click(namedButton('Finish side chat'))

      yield* play
        .expect(HtmlLocator.role('alert'))
        .toHaveText('Could not finish this side chat. Try again.')

      yield* play.expect(sideField).toExist()

      yield* play.click(namedButton('Delete side chat'))

      const dialog = HtmlLocator.role('alertdialog')

      yield* play.click(Locator.inside(dialog, namedButton('Delete side chat')))

      yield* play.expect(dialog).toBeAbsent()

      yield* play.expect(sideField).toBeAbsent()

      yield* play.expect(HtmlLocator.role('alert')).toBeAbsent()
    }),
  ))

test('a refused access change or deletion says why, and the next click works', () =>
  run(
    Effect.gen(function* () {
      const refusals = [
        new WorkspaceError({ reason: 'OpenRun' }),
        new WorkspaceError({ reason: 'Busy' }),
      ]

      const { runId: _run, ...chat } = listed({ status: 'Idle' })

      const { play } = yield* opened(
        [parentThread, chat],
        {
          changes: Effect.suspend(() => {
            const refusal = refusals.shift()

            return refusal === undefined ? Effect.void : Effect.fail(refusal)
          }),
          deletes: () => Effect.fail(new WorkspaceError({ reason: 'Busy' })),
        },
        chat.id,
      )

      const alert = HtmlLocator.role('alert')

      yield* play.click(namedButton('Allow changes'))

      yield* play.expect(alert).toHaveText('The run was still open. Try again.')

      yield* play.click(namedButton('Allow changes'))

      yield* play.expect(alert).toHaveText('This side chat is busy. Try again in a moment.')

      yield* play.click(namedButton('Allow changes'))

      yield* play.expect(namedButton('Make read-only')).toExist()

      yield* play.expect(alert).toBeAbsent()

      yield* play.click(namedButton('Delete side chat'))

      const dialog = HtmlLocator.role('alertdialog')

      yield* play.click(Locator.inside(dialog, namedButton('Delete side chat')))

      yield* play
        .expect(Locator.inside(dialog, alert))
        .toHaveText('This side chat is busy. Try again in a moment.')

      yield* play.expect(sideField).toExist()
    }),
  ))

test('two pending deletions each reach the server, and a refusal names its own side chat', () =>
  run(
    Effect.gen(function* () {
      const first = listed({ status: 'Idle' })
      const second = listed({ id: ThreadId.make('second'), title: 'Who asked?', status: 'Idle' })
      const refusal = yield* Deferred.make<void, WorkspaceError>()

      const { play, received } = yield* opened(
        [parentThread, first, second],
        { deletes: (id) => (id === first.id ? Deferred.await(refusal) : Effect.never) },
        first.id,
      )

      const dialog = HtmlLocator.role('alertdialog')
      const confirm = Locator.inside(dialog, namedButton('Delete side chat'))
      const secondTab = namedButton(/Who asked/u)

      yield* play.click(namedButton('Delete side chat'))

      yield* play.click(confirm)

      yield* play.click(secondTab)

      yield* play.click(namedButton('Delete side chat'))

      yield* play.click(confirm)

      yield* play.expect(secondTab).toBeAbsent()

      expect(received).toEqual([
        { _tag: 'Delete', id: first.id },
        { _tag: 'Delete', id: second.id },
      ])

      yield* Deferred.fail(refusal, new WorkspaceError({ reason: 'Busy' }))

      yield* play
        .expect(Locator.inside(dialog, HtmlLocator.role('alert')))
        .toHaveText('This side chat is busy. Try again in a moment.')

      yield* play.expect(dialog).toHaveText(/“Why half to even\?”/u)

      yield* play.expect(secondTab).toBeAbsent()
    }),
  ))

test('offers to discard an accepted side chat that the server no longer has', () =>
  run(
    Effect.gen(function* () {
      const { play, received } = yield* opened([parentThread], {
        starts: () => Effect.succeed('Gone'),
      })

      yield* play.mounted(
        Locator.inside(parentChat, parentField),
        ChipEditor,
        edited('/btw Why half to even?'),
      )

      yield* play.click(send)

      yield* play.click(namedButton('Discard side chat'))

      yield* play.expect(namedButton('Side chats')).toExist()

      expect(received).toHaveLength(1)

      expect(yield* loadSavedDrafts).toEqual([])
    }),
  ))

test('a link to a side chat opens it beside its parent', () =>
  run(
    Effect.gen(function* () {
      const chat = listed()
      const { play } = yield* opened([otherThread, parentThread, chat], undefined, chat.id)

      yield* play.expect(parentChat).toHaveText(/Totals round half to even/u)

      yield* play.expect(sideField).toExist()
    }),
  ))

test('keeps side chats out of workers and the sidebar, and adds one to the parent draft once', () =>
  run(
    Effect.gen(function* () {
      const question = {
        runId: parentRun,
        toolCallId: ToolCallId.make('ask'),
        questions: [
          {
            question: 'Which ledger?',
            field: 'SingleChoice' as const,
            options: [{ label: 'Sales' }, { label: 'Costs' }],
          },
        ],
      }

      const waiting = listed({ status: 'Waiting', pendingQuestion: question })

      const { sideChat: _side, ...worker } = listed({
        id: ThreadId.make('worker'),
        title: 'Audit src/api',
      })

      const { play, received } = yield* opened([{ ...parentThread }, waiting, worker, otherThread])

      const row = Locator.inside(
        HtmlLocator.role('complementary', { name: 'Workspace' }),
        namedButton(/^Audit money rounding/u),
      )

      yield* play
        .expect(Locator.inside(row, HtmlLocator.role('img', { name: 'Side chat waiting for you' })))
        .toExist()

      yield* play
        .expect(
          Locator.inside(
            HtmlLocator.role('complementary', { name: 'Workspace' }),
            Locator.text('Why half to even?'),
          ),
        )
        .toBeAbsent()

      yield* play.expect(namedButton('Workers: 1 running')).toExist()

      yield* play.click(openedPanel)

      yield* play
        .expect(
          Locator.inside(
            HtmlLocator.role('region', { name: 'All workers' }),
            Locator.text('Why half to even?'),
          ),
        )
        .toBeAbsent()

      yield* play.click(sideTab)

      yield* play.click(namedButton(/^Why half to even\?/u))

      yield* play.expect(namedButton('Stop side chat')).toExist()

      yield* play.click(namedButton('Add to chat'))

      yield* play.expect(namedButton('Added to chat')).toBeDisabled()

      yield* play.expect(Locator.inside(parentChat, parentField)).toExist()

      yield* TestClock.adjust('500 millis')

      const [draft] = yield* loadSavedDrafts

      expect(draft?.message.text.trim()).toBe('@Why half to even?')

      expect(draft?.message.mentions.map(({ target }) => target)).toEqual([
        { _tag: 'Thread', thread: waiting.id },
      ])

      yield* play.click(HtmlLocator.role('radio', { name: /Sales/u }))

      yield* play.click(namedButton('Submit'))

      expect(received).toMatchObject([
        { _tag: 'Submit', request: { id: waiting.id, answer: { toolCallId: 'ask' } } },
      ])
    }),
  ))

test('names the side chat in its alert, opens it beside the parent, and stays silent on screen', () =>
  run(
    Effect.gen(function* () {
      const store = Layer.succeed(KeyValueStore.KeyValueStore, yield* KeyValueStore.KeyValueStore)
      const chat = listed()
      const server = yield* sideChatServer([parentThread, chat, otherThread])

      const play = yield* HtmlPlay.make(server.app(store), {
        selected: otherId,
        initialPreferences: { ...defaultPreferences, inAppNotifications: true },
      })

      yield* play.expect(parentField).toExist()

      yield* server.edit(chat.id, (thread) => answered(thread, 'Banks round that way.'))

      const alert = Locator.text('Completed: Side chat: Why half to even?')

      yield* play.expect(alert).toExist()

      yield* play.click(namedButton('View result'))

      yield* play.expect(sideChat).toHaveText(/Banks round that way/u)

      yield* play.expect(parentChat).toHaveText(/Totals round half to even/u)

      expect(play.root.model()?.openAlerts).toEqual([])

      yield* server.edit(chat.id, (thread) => answered(thread, 'Since 1985.'))

      yield* play.expect(sideChat).toHaveText(/Since 1985/u)

      expect(server.announced).toEqual([3])

      yield* play.click(namedButton('Open as thread'))

      yield* play.expect(parentChat).toHaveText(/Since 1985/u)

      yield* play.expect(sideField).toBeAbsent()
    }),
  ))
