import { expect, test } from 'bun:test'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ContextExperiments } from '@harness/agent-loop/context-memory'
import { ProviderError } from '@harness/agent-loop/model-provider'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { MemoryNote } from '@harness/contracts/memory'
import { RunObserver } from '@harness/thread-runtime/run-observation'
import {
  harnessRuntimeLayer,
  ThreadCatalog,
  threadCatalogLayer,
  workToolServices,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
  stop,
  withOtherProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { watchThread } from './thread-watch.ts'
import { noMeterSources } from './workspace-meters.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

const models = withOtherProvider.map((model) => ({ ...model, contextWindow: 64_000 }))

const preference: MemoryNote = {
  kind: 'Preference',
  topic: 'Units',
  text: 'Prefer metric units',
  source: null,
}

const runtime = (provider: ReturnType<typeof scriptedProvider>) =>
  Effect.gen(function* () {
    const { database, cwd, id } = yield* threadProject

    const config = {
      model: 'stub',
      thinking: 'low',
      speed: 'standard',
      systemPrompt: 'Stable prompt',
    } as const

    const services = yield* Layer.build(
      harnessRuntimeLayer(database, cwd, config).pipe(
        Layer.provide([RunObserver.silent, provider.layer, workToolServices(database)]),
      ),
    )

    const catalog = Context.get(yield* Layer.build(threadCatalogLayer(database)), ThreadCatalog)
    const { memory } = catalog
    const loop = Context.get(services, AgentLoop)
    const store = Context.get(services, ThreadStore)

    const send = (text: string) =>
      loop.submit(id, text, 'Interrupt').pipe(Effect.andThen(loop.run(id)))

    const save = (note: MemoryNote) =>
      memory
        .read(cwd)
        .pipe(
          Effect.flatMap(({ version }) =>
            memory.update({ project: cwd, version, change: { _tag: 'Save', id: null, note } }),
          ),
        )

    return { store, id, memory, catalog, cwd, save, send, database }
  })

const compactOrders = (store: ThreadStore['Service'], id: ThreadId) =>
  Effect.gen(function* () {
    const inputId = InputId.make('source')
    const runId = RunId.make('first')

    yield* store.appendBatch(id, [
      {
        _tag: 'InputQueued',
        inputId,
        delivery: 'Interrupt',
        attachments: [],
        mentions: [],
        text: 'Correction: the saffron order is 51 crates.',
      },
      { _tag: 'InputAccepted', runId, inputId },
      { _tag: 'RunEnded', runId },
      {
        _tag: 'InputQueued',
        inputId: InputId.make('next'),
        text: 'Go on.',
        delivery: 'Interrupt',
        mentions: [],
        attachments: [],
      },
      { _tag: 'InputAccepted', inputId: InputId.make('next'), runId: RunId.make('next') },
      {
        _tag: 'HistoryCompacted',
        runId: RunId.make('next'),
        firstKept: 5,
        reason: 'Trigger',
        summary: 'Prior orders omitted.',
        dropped: 0,
        excerpts: [
          {
            category: 'Request',
            source: 1,
            text: 'Correction: the saffron order [excerpt omitted]',
          },
        ],
      },
      { _tag: 'RunEnded', runId: RunId.make('next') },
    ])
  })

test('the default request includes approved notes but never restores old messages on a look back', () =>
  run(
    Effect.gen(function* () {
      const provider = scriptedProvider([stop], models)
      const { store, id, save, send } = yield* runtime(provider)

      yield* save(preference)

      yield* compactOrders(store, id)

      yield* save({
        kind: 'Decision',
        topic: 'Orders',
        text: 'Ship on Monday.',
        source: { thread: id, sequence: 1, revision: 0 },
      })

      yield* send('What did we decide about saffron before?')

      const request = provider.requestAt(0)

      expect(request.memory).toMatchObject({ preferences: 1, decisions: 1, sources: 0 })

      expect(request.messages[0]).toMatchObject({
        _tag: 'RunNote',
        memory: true,
        text: expect.stringContaining('Prefer metric units'),
      })

      expect(JSON.stringify(request.messages[0])).toContain('Ship on Monday.')
      expect(JSON.stringify(request.messages)).not.toContain('51 crates')

      expect(request.messages.slice(1)).toEqual([
        { _tag: 'RunNote', text: 'Prior orders omitted.' },
        { _tag: 'UserMessage', text: 'Go on.', attachments: [], mentions: [] },
        {
          _tag: 'UserMessage',
          text: 'What did we decide about saffron before?',
          attachments: [],
          mentions: [],
        },
      ])
    }),
  ))

test('a large generation below the normal threshold changes the next cut only in the adaptive experiment', () =>
  run(
    Effect.gen(function* () {
      const answer = Stream.make(assistantText('a'.repeat(68_000)), {
        ...responseEnded(),
        usage: { input: 22_000, output: 20_000, cacheRead: 0, cacheWrite: 0 },
      })

      const followUp = Effect.gen(function* () {
        const provider = scriptedProvider([() => answer, stop], models)
        const { store, id, send } = yield* runtime(provider)

        yield* send('Review the following data. ' + 'x'.repeat(60_000))

        yield* send('Continue.')

        return (yield* store.read(id))
          .filter((event) => event._tag === 'HistoryCompacted')
          .map((event) => event.reason)
      })

      expect(yield* followUp).toEqual([])

      expect(
        yield* followUp.pipe(
          Effect.provideService(ContextExperiments, {
            adaptiveCompaction: true,
            reinsertHistory: false,
          }),
        ),
      ).toEqual(['Trigger'])
    }),
  ))

test('the context meter includes approved notes only while enabled and keeps them off the timeline', () =>
  run(
    Effect.gen(function* () {
      const { database, cwd, id, memory, save, send } = yield* runtime(
        scriptedProvider([stop], models),
      )

      yield* send('Continue.')

      const catalog = Layer.succeedContext(yield* Layer.build(threadCatalogLayer(database)))

      const workspace = yield* WorkspaceReader.pipe(
        Effect.provide(localWorkspace(database, catalog, { ...noMeterSources, models })),
      )

      const read = workspace.GetThread({ id })
      const changes = makeThreadChanges()

      const pull = yield* Stream.toPull(
        watchThread(workspace, { changes, tail: () => undefined }, id),
      )

      const watched = Effect.map(pull, ([frame]) =>
        frame._tag === 'Detail' ? frame.thread.meters?.contextSize?.tokens : frame._tag,
      )

      const prior = (yield* read).meters?.contextSize?.tokens ?? 0

      expect(yield* watched).toBe(prior)

      const note = yield* save(preference)
      const enabled = yield* read

      expect((enabled.meters?.contextSize?.tokens ?? 0) - prior).toBe(52)

      changes.publish(id, 'Interactive')

      expect(yield* watched).toBe(prior + 52)

      expect(JSON.stringify(enabled)).not.toContain('Prefer metric units')

      yield* memory.update({
        project: cwd,
        version: note.version,
        change: { _tag: 'Configure', policy: { ...note.policy, enabled: false } },
      })

      expect((yield* read).meters?.contextSize?.tokens).toBe(prior)

      changes.publish(id, 'Interactive')

      expect(yield* watched).toBe(prior)
    }).pipe(Effect.timeout('10 seconds')),
  ))

test('archiving the thread behind a decision removes it from the next request', () =>
  run(
    Effect.gen(function* () {
      const provider = scriptedProvider([stop, stop], models)
      const { store, catalog, cwd, save, send } = yield* runtime(provider)

      const source = yield* catalog.create({
        cwd,
        model: 'stub',
        thinking: 'low',
        speed: 'standard',
        systemPrompt: 'Stable prompt',
      })

      yield* compactOrders(store, source)

      yield* save({
        kind: 'Decision',
        topic: 'Orders',
        text: 'Ship on Monday.',
        source: { thread: source, sequence: 1, revision: 0 },
      })

      yield* send('Prepare the crates.')

      expect(provider.requestAt(0).memory).toMatchObject({ decisions: 1 })
      expect(JSON.stringify(provider.requestAt(0).messages)).toContain('Ship on Monday.')

      yield* catalog.archives.archive(source, 7)

      yield* send('Prepare the labels.')

      expect(provider.requestAt(1).memory).toBeUndefined()
      expect(JSON.stringify(provider.requestAt(1).messages)).not.toContain('Ship on Monday.')
    }),
  ))

const historyExperiment = (provider: ReturnType<typeof scriptedProvider>) =>
  Effect.map(runtime(provider), (services) => ({
    ...services,
    send: (text: string) =>
      services.send(text).pipe(
        Effect.provideService(ContextExperiments, {
          adaptiveCompaction: false,
          reinsertHistory: true,
        }),
      ),
  }))

test('saved context only reaches model requests, with stable prefixes and no replay of forgotten records', () =>
  run(
    Effect.gen(function* () {
      const provider = scriptedProvider([stop, stop, stop, stop, stop, stop], models)
      const { store, id, memory, cwd, save, send } = yield* runtime(provider)

      yield* save(preference)

      yield* send('Keep the batch small.')

      const initial = provider.requestAt(0)

      expect(initial.systemPrompt).toBe('Stable prompt')
      expect(initial.memory).toMatchObject({ preferences: 1, decisions: 0, sources: 0 })
      expect(JSON.stringify(initial.messages)).toContain('Prefer metric units')

      const decision = yield* save({
        kind: 'Decision',
        topic: 'Milling',
        text: 'Limit blocks to 50 cm.',
        source: { thread: id, sequence: 1, revision: 0 },
      })

      yield* send('Check the color.')

      const second = provider.requestAt(1)

      expect(second.memory).toMatchObject({ preferences: 1, decisions: 1, sources: 0 })
      expect(second.messages.slice(1, initial.messages.length)).toEqual(initial.messages.slice(1))
      expect(JSON.stringify(second.messages[0])).toContain('Limit blocks to 50 cm.')

      yield* send('Check milling dimensions.')

      const third = provider.requestAt(2)

      expect(third.memory).toMatchObject({ preferences: 1, decisions: 1, sources: 0 })
      expect(third.messages.slice(0, second.messages.length)).toEqual([...second.messages])

      expect(
        third.messages.filter((message) => message._tag === 'RunNote' && message.memory),
      ).toHaveLength(1)

      expect(third.messages.at(-1)).toMatchObject({
        _tag: 'UserMessage',
        text: 'Check milling dimensions.',
      })

      const off = yield* memory.update({
        project: cwd,
        version: decision.version,
        change: { _tag: 'Configure', policy: { ...decision.policy, enabled: false } },
      })

      yield* send('Check milling dimensions again.')

      expect(provider.requestAt(3).memory).toBeUndefined()
      expect(JSON.stringify(provider.requestAt(3).messages)).not.toContain('Limit blocks')
      expect(JSON.stringify(provider.requestAt(3).messages)).not.toContain('Prefer metric units')

      const on = yield* memory.update({
        project: cwd,
        version: off.version,
        change: { _tag: 'Configure', policy: decision.policy },
      })

      yield* send('Proceed.')

      expect(provider.requestAt(4).memory).toMatchObject({
        preferences: 1,
        decisions: 1,
        sources: 0,
      })

      yield* memory.update({ project: cwd, version: on.version, change: { _tag: 'Clear' } })

      yield* send('Have another look.')

      expect(provider.requestAt(5).memory).toBeUndefined()
      expect(JSON.stringify(provider.requestAt(5).messages)).not.toContain('Limit blocks')

      const history = JSON.stringify(yield* store.read(id))

      expect(history).not.toContain('Prefer metric units')
      expect(history).not.toContain('Limit blocks')
    }),
  ))

test('the request carries complete approved notes within its budget and points to the rest', () =>
  run(
    Effect.gen(function* () {
      const provider = scriptedProvider([stop], models)
      const { save, send } = yield* runtime(provider)
      const text = 'x'.repeat(1196) + '"end'

      for (let i = 0; i < 6; i++) {
        yield* save({ ...preference, topic: `Guide ${i}`, text })
      }

      yield* send('Proceed.')

      const request = provider.requestAt(0)
      const note = request.messages[0]

      expect(request.memory).toMatchObject({ preferences: 4, decisions: 0, sources: 0 })
      expect(request.memory?.characters).toBeLessThanOrEqual(6000)
      expect(request.memory?.characters).toBe(JSON.stringify(note).length + 1)
      expect(note?._tag === 'RunNote' && note.text).toContain('tools.recall({memory:{}})')
      expect(note?._tag === 'RunNote' && note.text.split(JSON.stringify(text))).toHaveLength(5)
    }),
  ))

test('an explicit look back after a cut reads the exact accepted correction and keeps the original text out of the summary', () =>
  run(
    Effect.gen(function* () {
      const provider = scriptedProvider([stop, stop], models)
      const { store, id, send } = yield* historyExperiment(provider)

      yield* compactOrders(store, id)

      yield* send('Check the saffron color.')

      expect(provider.requestAt(0).memory).toBeUndefined()

      yield* send('What did we decide about saffron before?')

      const request = provider.requestAt(1)

      expect(request.memory).toMatchObject({ sources: 1 })
      expect(request.messages[0]).toEqual({ _tag: 'RunNote', text: 'Prior orders omitted.' })
      expect(JSON.stringify(request.messages.at(-2))).toContain('51 crates')

      expect(request.messages.at(-1)).toMatchObject({
        _tag: 'UserMessage',
        text: 'What did we decide about saffron before?',
      })
    }),
  ))

test('overflow retries without optional context even when there is no history to cut', () =>
  run(
    Effect.gen(function* () {
      const provider = scriptedProvider(
        [
          () => Stream.fail(new ProviderError({ reason: 'ContextOverflow', message: 'Full' })),
          stop,
          stop,
        ],
        models,
      )

      const { store, id, save, send } = yield* runtime(provider)

      yield* save(preference)

      yield* send('Check dimensions.')

      expect(provider.requestAt(0).memory).toMatchObject({ preferences: 1 })

      expect(provider.requestAt(1).messages).toEqual([
        { _tag: 'UserMessage', text: 'Check dimensions.', attachments: [], mentions: [] },
      ])

      expect(
        (yield* store.read(id)).filter((event) => event._tag === 'InputAccepted'),
      ).toHaveLength(1)

      yield* send('Check them again.')

      const [retried = 0, noted = 0] = (yield* store.read(id)).flatMap((event) =>
        event._tag === 'ResponseEnded' ? [event.promptCharacters ?? 0] : [],
      )

      expect(retried).toBeGreaterThan(0)
      expect(noted - retried).toBe(208)
    }),
  ))

test('a held input that mentions a correction is not its own historical source', () =>
  run(
    Effect.gen(function* () {
      const provider = scriptedProvider([stop], models)
      const { store, id, send } = yield* historyExperiment(provider)
      const inputId = InputId.make('held')
      const runId = RunId.make('past')
      const text = 'Correction: the saffron order is 51 crates.'

      yield* store.appendBatch(id, [
        {
          _tag: 'InputQueued',
          inputId,
          delivery: 'Interrupt',
          attachments: [],
          mentions: [],
          text,
        },
        { _tag: 'InputAccepted', runId, inputId },
        {
          _tag: 'HistoryCompacted',
          runId,
          firstKept: 3,
          reason: 'Trigger',
          summary: 'Prior orders omitted.',
          dropped: 0,
          excerpts: [{ category: 'Request', source: 1, text }],
        },
        { _tag: 'RunEnded', runId },
      ])

      yield* send('Check the line items.')

      expect(provider.requestAt(0).memory).toBeUndefined()
    }),
  ))
