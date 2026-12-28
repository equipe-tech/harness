import { expect, setDefaultTimeout, test } from 'bun:test'

import { InputId, ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect, Option, Stream } from 'effect'

import { reply, run, startedInput, tagged } from './scenario.test-utils.ts'
import { ask, reasonOf, sideProject, sideServer, working } from './side-chats.fixture.ts'

setDefaultTimeout(30_000)

const side = ThreadId.make('side')
const settings = { model: 'stub', thinking: 'low', speed: 'standard' }

const once = <E>(work: Effect.Effect<unknown, E>) => {
  let done = false

  return Effect.suspend(() => {
    if (done) {
      return Effect.void
    }

    done = true

    return Effect.asVoid(work)
  })
}

const answeredParent = Effect.fnUntraced(function* (beforeRun?: Parameters<typeof sideServer>[2]) {
  const project = yield* sideProject

  const server = yield* sideServer(
    project,
    { Plan: reply('Planned.'), 'Why?': reply('Because.'), Wait: working },
    beforeRun,
  )

  const parent = yield* server.create('Plan')

  yield* server.settled(parent)

  return { ...server, ...project, parent }
})

const queuedInput = (id: ThreadId) => {
  const [queued] = startedInput(InputId.make(`input-${id}`), RunId.make('unused'))

  return { ...queued, text: 'Why?' }
}

const finishedRun = (name: string) => {
  const runId = RunId.make(name)

  return [...startedInput(InputId.make(name), runId), { _tag: 'RunEnded', runId }] as const
}

test('an archive leaves a chat alone that was opened as a thread after the archive listed it', () =>
  run(
    Effect.gen(function* () {
      const { rpc, parent, threads, store, authority, settled, send, change } =
        yield* answeredParent()

      const { sideChats } = threads
      const { list } = sideChats

      yield* rpc.StartSideChat(ask(parent, 'side', 'Why?'))

      yield* settled(side)

      const open = once(Effect.andThen(change(side, { _tag: 'OpenAsThread' }), send(side, 'Wait')))

      Object.assign(sideChats, {
        list: (id: ThreadId) => Effect.tap(list(id), () => open),
      })

      yield* rpc.ArchiveThread({ id: parent })

      expect(authority.running.has(side)).toBe(true)
      expect(tagged(yield* store.read(side), 'RunCancelled')).toEqual([])
      expect(Option.getOrThrow(yield* threads.find(side)).archivedAt).toBeNull()
      expect(Option.getOrThrow(yield* threads.find(parent)).archivedAt).toBeNumber()
    }),
  ))

test('an archive stops a chat that starts between the stop and the member read, but no parent run', () =>
  run(
    Effect.gen(function* () {
      const { rpc, parent, threads, store, authority, send, execution } = yield* answeredParent()
      const { archives, sideChats } = threads
      const { create, list } = sideChats
      const created = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const opening = ThreadId.make('opening')
      let lists = 0
      const { withWorkers } = archives

      yield* send(parent, 'Wait')

      yield* rpc.StartSideChat(ask(parent, 'earlier', 'Wait'))

      expect(yield* reasonOf(rpc.ArchiveThread({ id: parent }))).toBe('OpenRun')
      expect(authority.running.has(ThreadId.make('earlier'))).toBe(true)

      yield* execution.stop(parent)

      const start = once(rpc.StartSideChat(ask(parent, 'side', 'Wait')))

      const open = once(
        Effect.gen(function* () {
          yield* Effect.forkDetach(rpc.StartSideChat(ask(parent, 'opening', 'Wait')))

          yield* Deferred.await(created)
        }),
      )

      Object.assign(archives, {
        withWorkers: (id: ThreadId) =>
          Effect.flatMap(Deferred.isDone(release), (opened) =>
            Effect.andThen(opened ? start : Effect.void, withWorkers(id)),
          ),
      })

      Object.assign(sideChats, {
        create: (request: Parameters<typeof create>[0]) =>
          Effect.tap(create(request), () =>
            request.id === opening
              ? Effect.andThen(Deferred.succeed(created, undefined), Deferred.await(release))
              : Effect.void,
          ),
        list: (id: ThreadId) =>
          Effect.tap(list(id), () =>
            ++lists === 1
              ? open
              : Effect.when(Deferred.succeed(release, undefined), Effect.succeed(lists > 2)),
          ),
      })

      yield* Effect.ensuring(
        rpc.ArchiveThread({ id: parent }),
        Deferred.succeed(release, undefined),
      )

      for (const id of [side, opening]) {
        expect((yield* store.read(id)).at(-1)?._tag).toBe('RunCancelled')
      }

      for (const id of [parent, side, opening]) {
        expect(Option.getOrThrow(yield* threads.find(id)).archivedAt).toBeNumber()
      }
    }),
  ))

test('a refused deletion changes no thread that reads the parent, and a changed reader is read again', () =>
  run(
    Effect.gen(function* () {
      const { rpc, parent, threads, store, rows, settled, change } = yield* answeredParent()
      const { deletions } = threads
      const { remove } = deletions

      yield* rpc.StartSideChat(ask(parent, 'side', 'Why?'))

      yield* rpc.StartSideChat(ask(parent, 'attached', 'Why?'))

      yield* settled(side)

      yield* settled(ThreadId.make('attached'))

      yield* change(side, { _tag: 'OpenAsThread' })

      const impact = rpc.GetThreadDeletion({ id: parent })
      const { sideChats, ...undisclosed } = yield* impact

      expect(sideChats).toBe(1)

      expect(yield* reasonOf(rpc.DeleteThread({ id: parent, confirmed: undisclosed }))).toBe(
        'DeletionChanged',
      )

      const changing = (id: ThreadId) => {
        const write = once(store.appendBatch(id, finishedRun('late')))

        Object.assign(deletions, {
          remove: (...request: Parameters<typeof remove>) =>
            Effect.andThen(write, remove(...request)),
        })
      }

      const before = { rows: rows(side), detail: yield* rpc.GetThread({ id: side }) }

      changing(parent)

      expect(yield* reasonOf(rpc.DeleteThread({ id: parent, confirmed: yield* impact }))).toBe(
        'DeletionChanged',
      )

      expect({ rows: rows(side), detail: yield* rpc.GetThread({ id: side }) }).toEqual(before)

      changing(side)

      yield* rpc.DeleteThread({ id: parent, confirmed: yield* impact })

      const events = yield* store.read(side)

      expect(events.slice(-2).map(({ _tag }) => _tag)).toEqual([
        'RunEnded',
        'InheritedHistoryCompacted',
      ])

      expect(tagged(events, 'InheritedHistoryCompacted')).toMatchObject([
        { runId: 'late', summary: expect.stringContaining('Plan') },
      ])

      expect(rows(parent)).toEqual([])
    }),
  ))

test('only a retry of its message runs a finished side chat with a queued input, and runs it once', () =>
  run(
    Effect.gen(function* () {
      let finish: Effect.Effect<void> = Effect.void

      const { rpc, parent, threads, store, requests, settled, change, execution } =
        yield* answeredParent((id) => (id === side ? finish : Effect.void))

      const again = ThreadId.make('again')

      const asked = requests.length
      const question = ask(parent, 'side', 'Why?')

      for (const id of [side, again]) {
        yield* threads.sideChats.create({
          id,
          parent,
          through: 2,
          access: 'ReadOnly',
          settings,
          account: null,
        })

        yield* store.appendBatch(id, [queuedInput(id)])
      }

      finish = once(change(side, { _tag: 'Finish' })).pipe(Effect.orDie)

      yield* change(again, { _tag: 'Finish' })

      for (const id of [side, again]) {
        yield* execution.follow({ id, after: 1, resume: true }).pipe(Stream.runDrain)

        expect((yield* store.read(id)).map(({ _tag }) => _tag)).toEqual(['InputQueued'])
        expect((yield* rpc.GetThread({ id })).sideChat?.finishedAt).toBeNumber()
      }

      expect(requests).toHaveLength(asked)
      expect(yield* rpc.StartSideChat(question)).toBe(side)

      yield* rpc.SubmitThreadInput({
        id: again,
        inputId: InputId.make('input-again'),
        text: 'Why?',
      })

      for (const id of [side, again]) {
        const events = yield* settled(id)

        expect(tagged(events, 'InputQueued')).toHaveLength(1)
        expect(tagged(events, 'InputAccepted')).toMatchObject([{ inputId: `input-${id}` }])
        expect((yield* rpc.GetThread({ id })).sideChat).toEqual({ access: 'ReadOnly' })
      }

      expect(yield* rpc.StartSideChat(question)).toBe(side)
      expect(requests).toHaveLength(asked + 2)
    }),
  ))

test('runs of other threads do not make a saved response of an idle parent look open', () =>
  run(
    Effect.gen(function* () {
      const { rpc, parent, threads, store, authority } = yield* answeredParent()
      const runId = RunId.make('cut')
      let revision = 0

      const saved = yield* store.appendBatch(parent, [
        ...startedInput(InputId.make('cut'), runId),
        {
          _tag: 'ItemCompleted',
          runId,
          responseId: ResponseId.make('cut'),
          item: { _tag: 'AssistantText', text: 'The lexer' },
        },
      ])

      Object.defineProperty(authority, 'revision', { get: () => ++revision })

      yield* rpc.StartSideChat(ask(parent, 'side', 'Why?'))

      expect(Option.getOrThrow(yield* threads.find(side)).inherited).toEqual({
        from: parent,
        through: saved.at(-1)?.sequence ?? 0,
      })
    }),
  ))
