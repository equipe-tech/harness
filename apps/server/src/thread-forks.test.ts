import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ForkThread } from '@harness/contracts/thread-fork'
import type { TimelineEntry } from '@harness/contracts/workspace-rpc'
import { Effect, Option } from 'effect'

import { pollUntil, reply, run, tagged } from './scenario.test-utils.ts'
import { ask, reasonOf, sideProject, sideServer, working } from './side-chats.fixture.ts'

const replies = (events: ReadonlyArray<ThreadEvent>) =>
  tagged(events, 'ItemCompleted').flatMap(({ sequence, item }) =>
    item._tag === 'AssistantText' ? [sequence] : [],
  )

const spoken = (timeline: ReadonlyArray<TimelineEntry>) =>
  timeline.flatMap((entry) => (entry._tag === 'Message' ? [entry.text] : []))

const forked = ThreadId.make('fork')
const nested = ThreadId.make('nested')

const answeredTwice = Effect.gen(function* () {
  const project = yield* sideProject

  const server = yield* sideServer(project, {
    'First question': reply('First answer.'),
    'Second question': reply('Second answer.'),
    'Keep working': working,
    'Another way': reply('Another answer.'),
    'Deeper still': reply('Deeper answer.'),
    Hold: working,
  })

  const { store } = project
  const parent = yield* server.create('First question')

  yield* server.settled(parent)

  yield* server.send(parent, 'Second question')

  yield* pollUntil(store.read(parent), (events) => tagged(events, 'RunEnded').length === 2)

  yield* server.settled(parent)

  const [first = 0, second = 0] = replies(yield* store.read(parent))

  const fork = (id: ThreadId, options: Partial<ForkThread> = {}) =>
    server.rpc.ForkThread({
      id,
      thread: parent,
      title: 'First question fork',
      response: { thread: parent, sequence: first },
      ...options,
    })

  return { ...server, project, store, parent, first, second, fork }
})

test('forks once from an older response while the source runs, and continues on its own', () =>
  run(
    Effect.gen(function* () {
      const server = yield* answeredTwice
      const { project, store, parent, first, fork, rpc, requests, rows, send, settled } = server

      yield* send(parent, 'Keep working')

      yield* pollUntil(store.read(parent), (events) => replies(events).length === 3)

      const before = rows(parent)

      expect(yield* Effect.all([fork(forked), fork(forked)], { concurrency: 'unbounded' })).toEqual(
        [forked, forked],
      )

      expect(yield* fork(forked)).toBe(forked)

      const source = Option.getOrThrow(yield* project.threads.find(parent))
      const ends = tagged(yield* store.read(parent), 'RunEnded')

      expect(Option.getOrThrow(yield* project.threads.find(forked))).toEqual({
        ...source,
        inherited: { from: parent, through: ends[0]?.sequence ?? 0, forked: true },
      })

      expect(yield* rpc.GetThread({ id: forked })).toMatchObject({
        title: 'First question fork',
        status: 'Idle',
        inherited: { thread: parent, forked: true },
        timeline: [],
      })

      const [inherited, ...more] = yield* rpc.GetInheritedConversation({ id: forked })

      expect(more).toEqual([])
      expect(inherited).toMatchObject({ thread: parent, forked: true })
      expect(inherited?.earlier).toBeUndefined()
      expect(spoken(inherited?.timeline ?? [])).toEqual(['First question', 'First answer.'])

      yield* send(forked, 'Another way')

      yield* settled(forked)

      const request = requests.at(-1)

      const texts = (request?.messages ?? []).flatMap((message) =>
        message._tag === 'UserMessage' ? [message.text] : [],
      )

      const sent = JSON.stringify(request?.messages)

      expect(texts).toEqual(['First question', 'Another way'])
      expect(sent).toContain('First answer.')
      expect(sent).toContain('# Forked thread')
      expect(request?.cacheThread).toBe(parent)

      expect((yield* rpc.GetThread({ id: forked })).title).toBe('Another way')
      expect(rows(parent)).toEqual(before)
      expect(server.authority.running.has(parent)).toBe(true)

      expect(
        yield* reasonOf(fork(forked, { response: { thread: parent, sequence: first + 1 } })),
      ).toBe('InvalidInput')
    }),
  ))

test('forks a fork from its own response, from an inherited one and before its first message', () =>
  run(
    Effect.gen(function* () {
      const { project, parent, second, fork, rpc, requests, send, settled, store } =
        yield* answeredTwice

      yield* fork(forked)

      const untouched = ThreadId.make('untouched')
      const latest = { id: untouched, thread: forked, title: 'Copy fork' }

      expect(yield* rpc.ForkThread(latest)).toBe(untouched)
      expect(yield* rpc.ForkThread(latest)).toBe(untouched)

      yield* send(forked, 'Another way')

      yield* settled(forked)

      const [own = 0] = replies(yield* store.read(forked))

      yield* fork(nested, { thread: forked, response: { thread: forked, sequence: own } })

      const through = (id: ThreadId) =>
        Effect.map(project.threads.find(id), (thread) => Option.getOrThrow(thread).inherited)

      const sibling = ThreadId.make('sibling')

      yield* fork(sibling, { thread: nested })

      const link = yield* through(forked)

      expect(link).toMatchObject({ from: parent, forked: true })
      expect(yield* through(untouched)).toEqual(link)
      expect(yield* through(sibling)).toEqual(link)

      const segments = yield* rpc.GetInheritedConversation({ id: nested })

      expect(segments.map(({ thread, timeline }) => [thread, spoken(timeline)])).toEqual([
        [parent, ['First question', 'First answer.']],
        [forked, ['Another way', 'Another answer.']],
      ])

      yield* send(nested, 'Deeper still')

      yield* settled(nested)

      const asked = JSON.stringify(requests.at(-1)?.messages)

      for (const text of ['First answer.', 'Another answer.', 'Deeper still']) {
        expect(asked).toContain(text)
      }

      expect(asked).not.toContain('Second answer.')

      expect(
        yield* reasonOf(
          fork(ThreadId.make('later'), {
            thread: forked,
            response: { thread: parent, sequence: second },
          }),
        ),
      ).toBe('InvalidInput')
    }),
  ))

test('refuses every point that is not the end of a settled response', () =>
  run(
    Effect.gen(function* () {
      const { parent, first, fork, rpc, send, store, execution, project } = yield* answeredTwice

      yield* send(parent, 'Keep working')

      const events = yield* pollUntil(
        store.read(parent),
        (history) => replies(history).length === 3,
      )

      const [, , open = 0] = replies(events)
      const at = (sequence: number) => ({ response: { thread: parent, sequence } })
      const refused = (options: Partial<ForkThread>) => reasonOf(fork(forked, options))

      expect(yield* refused(at(1))).toBe('InvalidInput')
      expect(yield* refused(at(first + 1))).toBe('InvalidInput')
      expect(yield* refused(at(9999))).toBe('InvalidInput')
      expect(yield* refused(at(open))).toBe('InvalidInput')
      expect(yield* refused({ thread: ThreadId.make('missing') })).toBe('NotFound')

      expect(
        yield* refused({ response: { thread: ThreadId.make('other'), sequence: first } }),
      ).toBe('InvalidInput')

      const chat = ask(parent, 'side', 'Another way')

      yield* rpc.StartSideChat(chat)

      expect(yield* refused({ thread: chat.id })).toBe('WorkerThread')
      expect(Option.isNone(yield* project.threads.find(forked))).toBe(true)

      yield* execution.stop(parent)

      expect(yield* fork(forked, at(open))).toBe(forked)

      const { timeline } = yield* rpc.GetThread({ id: parent })

      const offered = timeline.flatMap((entry) =>
        entry._tag === 'Message' && entry.forkable ? [entry.sequence] : [],
      )

      expect(offered).toEqual(replies(yield* store.read(parent)))
    }),
  ))

test('archiving the source keeps its fork, and deletion waits for its run and then summarizes', () =>
  run(
    Effect.gen(function* () {
      const { parent, fork, rpc, send, store, execution, project } = yield* answeredTwice

      yield* fork(forked)

      yield* rpc.ArchiveThread({ id: parent })

      expect(Option.getOrThrow(yield* project.threads.find(forked)).archivedAt).toBeNull()
      expect(yield* reasonOf(fork(nested))).toBe('Archived')

      yield* rpc.SubmitThreadInput({ id: forked, inputId: InputId.make('hold'), text: 'Hold' })

      yield* pollUntil(store.read(forked), (events) => replies(events).length === 1)

      const remove = Effect.flatMap(rpc.GetThreadDeletion({ id: parent }), (confirmed) =>
        rpc.DeleteThread({ id: parent, confirmed }),
      )

      expect(yield* reasonOf(remove)).toBe('InheritorOpenRun')

      yield* execution.stop(forked)

      yield* remove

      expect(tagged(yield* store.read(forked), 'InheritedHistoryCompacted')).toHaveLength(1)
      expect(yield* rpc.GetInheritedConversation({ id: forked })).toEqual([])

      expect(yield* rpc.GetThread({ id: forked })).toMatchObject({
        inherited: { thread: parent, forked: true },
      })

      yield* send(forked, 'Another way')
    }),
  ))
