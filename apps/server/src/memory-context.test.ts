import { expect, test } from 'bun:test'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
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
  makeThreadAuthority,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer, Stream } from 'effect'

import {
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

    const { memory } = Context.get(yield* Layer.build(threadCatalogLayer(database)), ThreadCatalog)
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

    return { store, id, memory, cwd, save, send, database }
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

      expect(request.memory).toMatchObject({ preferences: 1, decisions: 1 })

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

test('the context meter includes approved notes only while enabled and keeps them off the timeline', () =>
  run(
    Effect.gen(function* () {
      const { database, cwd, id, memory, save, send } = yield* runtime(
        scriptedProvider([stop], models),
      )

      yield* send('Continue.')

      const catalog = Layer.succeedContext(yield* Layer.build(threadCatalogLayer(database)))

      const workspace = yield* WorkspaceReader.pipe(
        Effect.provide(
          localWorkspace(database, yield* makeThreadAuthority, catalog, {
            ...noMeterSources,
            models,
          }),
        ),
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

test('an open thread refreshes its context meter when only the decide tool becomes available', () =>
  run(
    Effect.gen(function* () {
      const { database, id, send } = yield* runtime(scriptedProvider([stop], models))

      yield* send('Continue.')

      const catalog = Layer.succeedContext(yield* Layer.build(threadCatalogLayer(database)))
      const { decisions } = yield* ThreadCatalog.pipe(Effect.provide(catalog))

      const workspace = yield* WorkspaceReader.pipe(
        Effect.provide(
          localWorkspace(database, yield* makeThreadAuthority, catalog, {
            ...noMeterSources,
            models,
            tools: {
              ...noMeterSources.tools,
              decide: { name: 'decide', description: 'x'.repeat(400), inputSchema: {} },
            },
          }),
        ),
      )

      const changes = makeThreadChanges()

      const pull = yield* Stream.toPull(
        watchThread(workspace, { changes, tail: () => undefined }, id),
      )

      const watched = Effect.map(pull, ([frame]) =>
        frame._tag === 'Detail' ? frame.thread.meters?.contextSize?.tokens : frame._tag,
      )

      const prior = (yield* workspace.GetThread({ id })).meters?.contextSize?.tokens ?? 0

      expect(yield* watched).toBe(prior)

      yield* decisions.configure({
        version: 'initial',
        observer: { enabled: true, model: 'observer', thinking: 'low' },
      })

      changes.publish(id, 'Interactive')

      expect(yield* watched).toBe(prior + 113)
    }).pipe(Effect.timeout('4 seconds')),
  ))

test('saved context only reaches model requests, with stable prefixes and no replay of forgotten records', () =>
  run(
    Effect.gen(function* () {
      const provider = scriptedProvider([stop, stop, stop, stop, stop, stop], models)
      const { store, id, memory, cwd, save, send } = yield* runtime(provider)

      yield* save(preference)

      yield* send('Keep the batch small.')

      const initial = provider.requestAt(0)

      expect(initial.systemPrompt).toBe('Stable prompt')
      expect(initial.memory).toMatchObject({ preferences: 1, decisions: 0 })
      expect(JSON.stringify(initial.messages)).toContain('Prefer metric units')

      const decision = yield* save({
        kind: 'Decision',
        topic: 'Milling',
        text: 'Limit blocks to 50 cm.',
        source: { thread: id, sequence: 1, revision: 0 },
      })

      yield* send('Check the color.')

      const second = provider.requestAt(1)

      expect(second.memory).toMatchObject({ preferences: 1, decisions: 1 })
      expect(second.messages.slice(1, initial.messages.length)).toEqual(initial.messages.slice(1))
      expect(JSON.stringify(second.messages[0])).toContain('Limit blocks to 50 cm.')

      yield* send('Check milling dimensions.')

      const third = provider.requestAt(2)

      expect(third.memory).toMatchObject({ preferences: 1, decisions: 1 })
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

      expect(request.memory).toMatchObject({ preferences: 4, decisions: 0 })
      expect(request.memory?.characters).toBeLessThanOrEqual(6000)
      expect(request.memory?.characters).toBe(JSON.stringify(note).length + 1)
      expect(note?._tag === 'RunNote' && note.text).toContain('tools.recall({memory:{}})')
      expect(note?._tag === 'RunNote' && note.text.split(JSON.stringify(text))).toHaveLength(5)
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
