import { expect, test } from 'bun:test'

import { appendReplacement } from '@harness/agent-loop/message-replacement'
import { ProviderError } from '@harness/agent-loop/model-provider'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ReplacedInput } from '@harness/contracts/thread-edit'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, Stream } from 'effect'

import { pollUntil, reply, run, startedInput, tagged } from './scenario.test-utils.ts'
import { ask, reasonOf, sideProject, sideServer, working, spoken } from './side-chats.fixture.ts'

const asked = (request: ModelRequest | undefined) =>
  (request?.messages ?? []).flatMap((message) =>
    message._tag === 'UserMessage' ? [message.text] : [],
  )

const inputs = (events: ReadonlyArray<ThreadEvent>) =>
  tagged(events, 'InputAccepted').map(({ inputId }) => inputId)

const limited = () =>
  Stream.fail(new ProviderError({ reason: 'UsageLimitReached', message: 'Limit reached.' }))

const edited = InputId.make('edited')

const conversation = Effect.gen(function* () {
  const project = yield* sideProject

  const replies = {
    'First question': reply('First answer.'),
    'Second question': reply('Second answer.'),
    'Third question': reply('Third answer.'),
    'Edited question': reply('Edited answer.'),
    'Another edit': reply('Another answer.'),
    Aside: reply('Aside answer.'),
    'Keep working': working,
    'Hit the limit': limited,
  }

  const server = yield* sideServer(project, replies)
  const { store } = project
  const id = yield* server.create('First question')

  yield* server.settled(id)

  const say = Effect.fnUntraced(function* (text: string, thread = id) {
    const inputId = yield* server.send(thread, text)

    yield* server.settled(thread)

    return inputId
  })

  const edit = (
    replaces: ReplacedInput,
    { text = 'Edited question', inputId = edited, thread = id } = {},
  ) => server.rpc.EditThreadInput({ id: thread, inputId, text, replaces })

  const messages = (thread = id) =>
    Effect.map(server.rpc.GetThread({ id: thread }), ({ timeline }) => spoken(timeline))

  const [first = edited] = inputs(yield* store.read(id))

  return { ...server, project, replies, store, id, first, say, edit, messages }
})

test('returns to before the message, keeps the stored events and asks with the earlier prefix', () =>
  run(
    Effect.gen(function* () {
      const { id, requests, rows, say, edit, settled, messages, store } = yield* conversation
      const second = yield* say('Second question')
      const prefix = JSON.stringify(requests.at(-1)?.messages.slice(0, -1))
      const latest = yield* say('Third question')
      const before = rows(id)

      expect(yield* edit({ inputId: second, latest })).toBe(edited)

      yield* settled(id)

      expect(yield* messages()).toEqual([
        'First question',
        'First answer.',
        'Edited question',
        'Edited answer.',
      ])

      const request = requests.at(-1)

      expect(asked(request)).toEqual(['First question', 'Edited question'])
      expect(JSON.stringify(request?.messages.slice(0, -1))).toBe(prefix)
      expect(JSON.stringify(request?.messages)).not.toContain('Third')
      expect(rows(id).slice(0, before.length)).toEqual(before)

      const events = yield* store.read(id)

      expect(tagged(events, 'HistoryRewound')).toMatchObject([{ inputId: second }])
      expect(events.at(-1)?.sequence).toBe(rows(id).length)
    }),
  ))

test('edits the first message and then an edited message', () =>
  run(
    Effect.gen(function* () {
      const { first, requests, id, say, edit, settled, messages } = yield* conversation
      const latest = yield* say('Second question')

      yield* edit({ inputId: first, latest })

      yield* settled(id)

      expect(asked(requests.at(-1))).toEqual(['Edited question'])

      const again = InputId.make('again')

      yield* edit({ inputId: edited, latest: edited }, { text: 'Another edit', inputId: again })

      yield* settled(id)

      expect(asked(requests.at(-1))).toEqual(['Another edit'])
      expect(yield* messages()).toEqual(['Another edit', 'Another answer.'])
    }),
  ))

test('refuses a live run, and replaces a message after the user stops it', () =>
  run(
    Effect.gen(function* () {
      const { id, rpc, requests, store, rows, edit, settled, say, send, ...server } =
        yield* conversation

      const stopped = yield* send(id, 'Keep working')

      yield* pollUntil(
        Effect.sync(() => requests.length),
        (count) => count === 2,
      )

      const before = rows(id)
      const replaces = { inputId: stopped, latest: stopped }

      expect(yield* reasonOf(edit(replaces))).toBe('Busy')
      expect(rows(id)).toEqual(before)

      const { runId } = yield* rpc.GetThread({ id })

      if (runId === undefined) {
        throw new Error('Expected a live run')
      }

      yield* rpc.CancelThreadRun({ id, runId })

      yield* pollUntil(
        Effect.sync(() => server.authority.running.has(id)),
        (live) => !live,
      )

      const latest = yield* say('Second question')

      yield* edit({ inputId: stopped, latest })

      yield* settled(id)

      expect(asked(requests.at(-1))).toEqual(['First question', 'Edited question'])
      expect(JSON.stringify(requests.at(-1)?.messages)).not.toContain('cancelled')
      expect(tagged(yield* store.read(id), 'RunCancelled')).toEqual([])
    }),
  ))

test('closes a run that a usage limit paused before it replaces the message', () =>
  run(
    Effect.gen(function* () {
      const { id, requests, edit, settled, messages, ...server } = yield* conversation
      const paused = yield* server.send(id, 'Hit the limit')

      yield* pollUntil(
        server.rpc.GetThread({ id }),
        ({ timeline, status }) => timeline.at(-1)?._tag === 'RunStopped' && status !== 'Running',
      )

      yield* edit({ inputId: paused, latest: paused })

      yield* settled(id)

      expect(asked(requests.at(-1))).toEqual(['First question', 'Edited question'])

      expect(yield* messages()).toEqual([
        'First question',
        'First answer.',
        'Edited question',
        'Edited answer.',
      ])
    }),
  ))

test('a message that waits behind a usage limit runs after the edited message', () =>
  run(
    Effect.gen(function* () {
      const { id, requests, store, edit, send } = yield* conversation
      const paused = yield* send(id, 'Hit the limit')

      yield* pollUntil(store.read(id), (events) => events.at(-1)?._tag === 'RunPaused')

      const waiting = InputId.make('waiting')

      yield* Effect.flatMap(ThreadStore, (threads) =>
        threads.append(id, {
          _tag: 'InputQueued',
          inputId: waiting,
          text: 'Third question',
          delivery: 'FollowUp',
          attachments: [],
          mentions: [],
        }),
      ).pipe(Effect.provideService(ThreadStore, store))

      yield* edit({ inputId: paused, latest: paused })

      const events = yield* pollUntil(
        store.read(id),
        (saved) => tagged(saved, 'RunEnded').length === inputs(saved).length,
      )

      expect(inputs(events).slice(1)).toEqual([edited, waiting])

      expect(asked(requests.at(-1))).toEqual([
        'First question',
        'Edited question',
        'Third question',
      ])
    }),
  ))

test('accepts one of two windows, repeats a lost reply and refuses a stale conversation', () =>
  run(
    Effect.gen(function* () {
      const { id, requests, store, say, edit, settled } = yield* conversation
      const second = yield* say('Second question')
      const replaces = { inputId: second, latest: second }
      const other = { text: 'Another edit', inputId: InputId.make('other') }

      const results = yield* Effect.all(
        [edit(replaces), edit(replaces), edit(replaces, other)].map(Effect.result),
        { concurrency: 'unbounded' },
      )

      yield* settled(id)

      expect(results.filter(({ _tag }) => _tag === 'Success').length).toBeGreaterThan(0)

      const events = yield* store.read(id)
      const [, winner = second, ...more] = inputs(events)

      expect(more).toEqual([])
      expect(tagged(events, 'HistoryRewound')).toHaveLength(1)

      const won = winner === edited ? {} : other
      const count = requests.length

      expect(yield* edit(replaces, won)).toBe(winner)
      expect(requests).toHaveLength(count)
      expect(yield* store.read(id)).toEqual(events)

      yield* say('Third question')

      expect(
        yield* reasonOf(
          edit({ inputId: winner, latest: winner }, { inputId: InputId.make('stale') }),
        ),
      ).toBe('InvalidInput')
    }),
  ))

test('does not run a removed message again when its request repeats', () =>
  run(
    Effect.gen(function* () {
      const { id, requests, rpc, say, edit, settled } = yield* conversation
      const second = yield* say('Second question')

      yield* edit({ inputId: second, latest: second })

      yield* settled(id)

      const count = requests.length
      const repeated = { id, inputId: second, text: 'Second question' }

      expect(yield* rpc.SubmitThreadInput(repeated)).toBe(second)
      expect(requests).toHaveLength(count)
    }),
  ))

test('a fork and a side chat keep the range they inherited, and a side chat edits its own', () =>
  run(
    Effect.gen(function* () {
      const { id, rpc, requests, store, say, edit, settled, messages } = yield* conversation
      const second = yield* say('Second question')
      const answer = tagged(yield* store.read(id), 'ItemCompleted').at(-1)?.sequence ?? 0
      const fork = ThreadId.make('fork')
      const side = ThreadId.make('side')

      yield* rpc.ForkThread({
        id: fork,
        thread: id,
        title: 'Fork',
        response: { thread: id, sequence: answer },
      })

      yield* rpc.StartSideChat(ask(id, 'side', 'Aside'))

      yield* settled(side)

      yield* edit({ inputId: second, latest: second })

      yield* settled(id)

      const [inherited] = yield* rpc.GetInheritedConversation({ id: fork })

      expect(spoken(inherited?.timeline ?? [])).toEqual([
        'First question',
        'First answer.',
        'Second question',
        'Second answer.',
      ])

      yield* say('Third question', fork)

      expect(asked(requests.at(-1))).toEqual([
        'First question',
        'Second question',
        'Third question',
      ])

      const aside = InputId.make('input-side')

      yield* edit(
        { inputId: aside, latest: aside },
        { text: 'Another edit', inputId: InputId.make('aside-edit'), thread: side },
      )

      yield* settled(side)

      expect(asked(requests.at(-1))).toEqual(['First question', 'Second question', 'Another edit'])
      expect(yield* messages(side)).toEqual(['Another edit', 'Another answer.'])
    }),
  ))

test('replaces the message of a run that stopped with its process', () =>
  run(
    Effect.gen(function* () {
      const { id, requests, store, edit, settled } = yield* conversation
      const interrupted = InputId.make('interrupted')

      yield* store.appendBatch(id, startedInput(interrupted, RunId.make('interrupted-run')))

      yield* edit({ inputId: interrupted, latest: interrupted })

      yield* settled(id)

      expect(asked(requests.at(-1))).toEqual(['First question', 'Edited question'])
    }),
  ))

test('a restart between the saved edit and its run answers a retry with one run', () =>
  run(
    Effect.gen(function* () {
      const { id, project, replies, store, say } = yield* conversation
      const second = yield* say('Second question')
      const replaces = { inputId: second, latest: second }

      yield* appendReplacement(store, id, replaces, {
        _tag: 'InputQueued',
        inputId: edited,
        text: 'Edited question',
        delivery: 'Interrupt',
        attachments: [],
        mentions: [],
      })

      const restarted = yield* sideServer(project, replies)
      const request = { id, inputId: edited, text: 'Edited question', replaces }

      expect(yield* restarted.rpc.EditThreadInput(request)).toBe(edited)

      yield* restarted.settled(id)

      const events = yield* store.read(id)

      expect(inputs(events).slice(1)).toEqual([edited])
      expect(tagged(events, 'HistoryRewound')).toHaveLength(1)
      expect(asked(restarted.requests.at(-1))).toEqual(['First question', 'Edited question'])
    }),
  ))

test('reads the same conversation after a restart', () =>
  run(
    Effect.gen(function* () {
      const { id, project, replies, say, edit, settled } = yield* conversation
      const second = yield* say('Second question')

      yield* edit({ inputId: second, latest: second })

      yield* settled(id)

      const restarted = yield* sideServer(project, replies)

      expect(spoken((yield* restarted.rpc.GetThread({ id })).timeline)).toEqual([
        'First question',
        'First answer.',
        'Edited question',
        'Edited answer.',
      ])

      yield* restarted.send(id, 'Third question')

      yield* restarted.settled(id)

      expect(asked(restarted.requests.at(-1))).toEqual([
        'First question',
        'Edited question',
        'Third question',
      ])
    }),
  ))
