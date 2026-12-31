import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { privateMemory } from '@harness/contracts/memory'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import {
  runtimeToolDefinitions,
  ThreadCatalog,
  threadCatalogLayer,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Fiber, Layer, Option, Stream } from 'effect'

import {
  answer,
  calls,
  scriptedProvider,
  stop,
  toolCall,
  withOtherProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { agentDrafts } from './decide-tool.ts'
import {
  nextSuggestion,
  resultOf,
  reviewProvider,
  run,
  threadProject,
  watchHost,
} from './scenario.test-utils.ts'
import { makeThreadEnvironment } from './thread-environment.ts'
import { makeWorkspaceDecisions } from './workspace-decisions.ts'

const models = withOtherProvider.map((model) => ({ ...model, contextWindow: 64_000 }))
const observer = { enabled: true, model: 'stub-claude', thinking: 'low' }
const draft = { choice: 'Round distances at the last step.', why: 'Avoid drift.' }
const propose = calls(() => toolCall('decide', 'suggest', draft))

type Scripts = Parameters<typeof scriptedProvider>[0]

const setup = Effect.fnUntraced(function* (scripts: Scripts, reviews: Scripts = []) {
  const { database, cwd: project, directory, id: thread } = yield* threadProject
  const catalog = Layer.succeedContext(yield* Layer.build(threadCatalogLayer(database)))
  const threads = yield* ThreadCatalog.pipe(Effect.provide(catalog))
  const main = scriptedProvider(scripts, models)
  const secondary = scriptedProvider(reviews, models)
  const ledger = yield* QuotaLedger.pipe(Effect.provide(QuotaLedger.discard))
  const closed = Deferred.makeUnsafe<void>()

  const decisions = yield* makeWorkspaceDecisions(
    {
      ...threads.decisions,
      unanswered: (ids) =>
        Effect.gen(function* () {
          yield* threads.decisions.unanswered(ids)

          if (ids.length) {
            yield* Deferred.succeed(closed, undefined)
          }
        }),
    },
    yield* reviewProvider(secondary),
    ledger,
  )

  const tools = yield* runtimeToolDefinitions(
    database,
    models,
    undefined,
    undefined,
    decisions.decide,
  )

  const { runtime } = yield* makeThreadEnvironment(
    database,
    () => main.layer,
    decisions.observe,
    watchHost,
    directory,
    tools.loop,
    catalog,
  )

  const turn = Effect.fnUntraced(function* (id = thread) {
    const services = yield* runtime(Option.getOrThrow(yield* threads.find(id)))
    const loop = Context.get(services, AgentLoop)

    yield* loop.submit(id, 'Use metric lengths.', 'Interrupt')

    yield* loop.run(id)

    return yield* Context.get(services, ThreadStore).read(id)
  })

  const scope = { project, thread }
  const { service } = decisions
  const enable = service.configure({ version: 'initial', observer })

  const pending = nextSuggestion(decisions, scope)

  return {
    main,
    secondary,
    enable,
    turn,
    threads,
    scope,
    service,
    pending,
    database,
    closed,
    decisions,
  }
})

test('a human interruption during receipt lookup cannot reserve the next proposal', () =>
  run(
    Effect.gen(function* () {
      const { threads, scope } = yield* setup([])
      const { thread: threadId, project } = scope
      const runId = RunId.make('interrupted')
      const late = ToolCallId.make('late')
      const started = Deferred.makeUnsafe<void>()
      const release = Deferred.makeUnsafe<void>()
      const grant = { version: 'current', project }

      const drafts = agentDrafts({
        ...threads.decisions,
        agentDraft: (thread, runId, toolCallId) =>
          Effect.gen(function* () {
            if (toolCallId === late) {
              yield* Deferred.succeed(started, undefined)

              yield* Deferred.await(release)
            }

            return {
              ...grant,
              thread,
              runId,
              toolCallId,
              revision: 0,
              sequence: toolCallId === late ? 2 : 5,
            }
          }),
      })

      const call = yield* drafts.tool.bind(grant).prepare(draft)

      const invoke = (toolCallId: ToolCallId) =>
        call.run({ threadId, runId, toolCallId, workingDirectory: project }).pipe(Effect.result)

      const inFlight = yield* invoke(late).pipe(Effect.forkScoped)

      yield* Deferred.await(started)

      drafts.take(threadId, {
        _tag: 'InputQueued',
        sequence: 3,
        recordedAt: 0,
        inputId: InputId.make('correction'),
        delivery: 'Interrupt',
        text: 'Change the units.',
        attachments: [],
        mentions: [],
      })

      yield* Deferred.succeed(release, undefined)

      const first = yield* Fiber.join(inFlight)
      const second = yield* invoke(ToolCallId.make('current'))

      expect([first._tag, second._tag]).toEqual(['Failure', 'Success'])
    }),
  ))

const waitingDraft = Effect.fnUntraced(function* ({
  database,
  decisions,
  enable,
  scope,
  service,
}: Effect.Success<ReturnType<typeof setup>>) {
  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
  const { thread: threadId, project } = scope
  const runId = RunId.make('original')
  const toolCallId = ToolCallId.make('proposal')
  const inputId = InputId.make('request')

  const append = Effect.fnUntraced(function* (data: ThreadEventData) {
    const event = yield* store.append(threadId, data)

    decisions.observe({ _tag: 'EventAppended', threadId, event })
  })

  const queued = {
    _tag: 'InputQueued',
    inputId,
    text: 'Review measurements.',
    delivery: 'Interrupt',
    attachments: [],
    mentions: [],
  } as const

  yield* enable

  const { version } = yield* service.get(scope)
  const tool = decisions.decide.bind({ project, version })
  const call = yield* tool.prepare(draft)

  yield* append(queued)

  yield* append({ _tag: 'InputAccepted', runId, inputId })

  yield* append({
    _tag: 'ItemCompleted',
    runId,
    responseId: ResponseId.make('turn'),
    item: { _tag: 'ToolCall', name: 'decide', toolCallId, arguments: {} },
  })

  yield* call.run({ threadId, runId, toolCallId, workingDirectory: project })

  yield* append({
    _tag: 'ToolCallFinished',
    runId,
    toolCallId,
    outcome: { _tag: 'Completed', content: 'Staged' },
  })

  const followUp = InputId.make('follow-up')

  yield* append({ ...queued, inputId: followUp, text: '', continuation: true })

  yield* append({ _tag: 'InputAccepted', inputId: followUp, runId })

  yield* append({ _tag: 'RunEnded', runId, waits: [{ id: 1, runId }] })

  return Effect.gen(function* () {
    const final = RunId.make('final')
    const automatic = InputId.make('automatic')

    yield* append({ ...queued, inputId: automatic, text: '', continuation: true })

    yield* append({ _tag: 'InputAccepted', inputId: automatic, runId: final })

    yield* append({ _tag: 'RunEnded', runId: final })
  })
})

const reviewed = (launched: Deferred.Deferred<void>) => () =>
  Stream.fromEffectDrain(Deferred.succeed(launched, undefined)).pipe(
    Stream.concat(answer('{"proposal":null}')()),
  )

test('the card waits for automatic follow-ups and retains the original completed tool source', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* setup([])
      const { scope, secondary, service, pending } = fixture
      const resume = yield* waitingDraft(fixture)

      expect((yield* service.get(scope)).proposal).toBeNull()

      yield* resume

      expect((yield* pending).proposal).toMatchObject({
        author: 'Agent',
        ...draft,
        source: { thread: scope.thread, sequence: 4, revision: 0 },
      })

      expect(secondary.requests).toEqual([])
    }),
  ))

test('archiving a waiting thread drops its draft and leaves the turn to the observer', () =>
  run(
    Effect.gen(function* () {
      const launched = Deferred.makeUnsafe<void>()
      const fixture = yield* setup([], [reviewed(launched)])
      const { scope, service, threads } = fixture
      const resume = yield* waitingDraft(fixture)

      yield* threads.archives.archive(scope.thread, 1)

      yield* service.refresh(null)

      yield* threads.archives.unarchive(scope.thread)

      yield* resume

      yield* Deferred.await(launched)

      expect((yield* service.get(scope)).proposal).toBeNull()
    }).pipe(Effect.timeout('4 seconds')),
  ))

test('the oldest unfinished draft makes room for a new one', () =>
  run(
    Effect.gen(function* () {
      const { threads, scope } = yield* setup([])
      const { project } = scope
      const runId = RunId.make('waiting')
      const grant = { version: 'current', project }

      const drafts = agentDrafts({
        ...threads.decisions,
        agentDraft: (thread, runId, toolCallId) =>
          Effect.succeed({ ...grant, thread, runId, toolCallId, revision: 0, sequence: 2 }),
      })

      const call = yield* drafts.tool.bind(grant).prepare(draft)
      const toolCallId = ToolCallId.make('suggest')

      const stage = (key: number) =>
        call
          .run({
            threadId: ThreadId.make(`thread-${key}`),
            runId,
            toolCallId,
            workingDirectory: project,
          })
          .pipe(Effect.result)

      const staged = yield* Effect.forEach(
        Array.from({ length: 65 }, (_, key) => key),
        stage,
      )

      expect(staged.filter(({ _tag }) => _tag === 'Failure')).toEqual([])

      const finish = (key: number) =>
        drafts.take(ThreadId.make(`thread-${key}`), {
          _tag: 'RunEnded',
          runId,
          sequence: 3,
          recordedAt: 0,
        })

      expect(finish(0)).toBeUndefined()
      expect(finish(1)).toMatchObject({ thread: 'thread-1', ...draft })
      expect(finish(64)).toMatchObject({ thread: 'thread-64', ...draft })
    }),
  ))

test('a draft that repeats a standing decision leaves its turn to the observer', () =>
  run(
    Effect.gen(function* () {
      const launched = Deferred.makeUnsafe<void>()

      const { enable, turn, scope, service, pending, secondary } = yield* setup(
        [propose, stop, propose, stop],
        [reviewed(launched)],
      )

      yield* enable

      yield* turn()

      const view = yield* pending
      const proposal = Option.getOrThrow(Option.fromNullOr(view.proposal))

      yield* service.update({
        ...scope,
        version: view.version,
        change: { _tag: 'Accept', id: proposal.id, text: { ...draft, instead: null } },
      })

      yield* turn()

      yield* Deferred.await(launched)

      expect(secondary.requests).toHaveLength(1)
      expect((yield* service.get(scope)).proposal).toBeNull()
    }).pipe(Effect.timeout('4 seconds')),
  ))

test('decide stages a single private agent draft and shares only the text a human approves', () =>
  run(
    Effect.gen(function* () {
      const malformed = calls(() =>
        toolCall('decide', 'bad', { choice: 'Private rejected argument', author: 'User' }),
      )

      const repeated = calls(() =>
        toolCall('decide', 'repeat', { choice: 'Another private draft' }),
      )

      const sideCall = calls(() => toolCall('decide', 'side-call', draft))

      const { main, secondary, enable, turn, threads, scope, service, pending, database } =
        yield* setup([malformed, propose, repeated, answer('Ready.'), sideCall, stop, stop])

      yield* enable

      const events = yield* turn()
      const view = yield* pending
      const proposal = Option.getOrThrow(Option.fromNullOr(view.proposal))
      const source = events.find((event) => event.sequence === proposal.source.sequence)

      expect(view.decisions).toEqual([])
      expect(proposal).toMatchObject({ ...draft, instead: null, author: 'Agent', quote: null })
      expect(source).toMatchObject({ _tag: 'ToolCallFinished', toolCallId: 'suggest' })
      expect(main.requestAt(0).tools.map(({ name }) => name)).toContain('decide')

      expect(
        main.requestAt(0).tools.find(({ name }) => name === 'exec')?.description,
      ).not.toContain('tools.decide')

      expect(resultOf(main.requestAt(1), 'bad')?.outcome).toMatchObject({ _tag: 'Failed' })
      expect(resultOf(main.requestAt(2), 'suggest')?.outcome).toMatchObject({ _tag: 'Completed' })
      expect(resultOf(main.requestAt(3), 'repeat')?.outcome).toMatchObject({ _tag: 'Failed' })

      expect(JSON.stringify([events, main.requests])).not.toMatch(
        /Round distances|Avoid drift|Private rejected|Another private/u,
      )

      const end = events.findLast((event) => event._tag === 'RunEnded')

      if (!end) {
        throw new Error('Expected a committed run end')
      }

      const edit = { ...draft, choice: 'Keep full precision until display.', instead: null }

      const accept = service.update({
        ...scope,
        version: view.version,
        change: { _tag: 'Accept', id: proposal.id, text: edit },
      })

      expect((yield* accept).decisions).toMatchObject([{ number: 1, author: 'Agent', ...edit }])
      expect(yield* accept.pipe(Effect.flip)).toMatchObject({ reason: 'Busy' })

      const side = ThreadId.make('side')

      yield* threads.sideChats.create({
        id: side,
        parent: scope.thread,
        through: end.sequence,
        access: 'Edits',
        settings: { model: 'stub', thinking: 'low', speed: 'standard' },
        account: null,
      })

      yield* turn(side)

      expect(main.requestAt(4).tools.map(({ name }) => name)).not.toContain('decide')
      expect(resultOf(main.requestAt(5), 'side-call')?.outcome).toMatchObject({ _tag: 'Failed' })

      expect(JSON.stringify(main.requestAt(5).messages)).not.toMatch(
        /Round distances|Keep full precision/u,
      )

      expect(secondary.requests).toEqual([])

      {
        using db = new Database(database, { readonly: true })

        expect(db.query('SELECT * FROM decision_observations').all()).toEqual([])
      }

      yield* turn()

      expect(JSON.stringify(main.requestAt(6).messages)).toContain(edit.choice)
      expect(JSON.stringify(main.requestAt(6).messages)).not.toContain(draft.choice)
    }),
  ))

test('a late observer result cannot displace an agent card or revive it after dismissal', () =>
  run(
    Effect.gen(function* () {
      const launched = Deferred.makeUnsafe<void>()
      const release = Deferred.makeUnsafe<void>()

      const review = answer(
        JSON.stringify({
          proposal: {
            choice: 'Use metres.',
            instead: null,
            why: null,
            operation: 'Add',
            target: null,
            sequence: 2,
            quote: 'metric lengths',
          },
        }),
      )

      const { turn, enable, scope, service, pending, closed, secondary } = yield* setup(
        [stop, propose, stop],
        [
          () =>
            Stream.fromEffectDrain(
              Deferred.succeed(launched, undefined).pipe(Effect.andThen(Deferred.await(release))),
            ).pipe(Stream.concat(review())),
        ],
      )

      yield* enable

      yield* turn()

      yield* Deferred.await(launched)

      yield* turn()

      const view = yield* pending
      const proposal = Option.getOrThrow(Option.fromNullOr(view.proposal))

      expect(proposal.author).toBe('Agent')

      yield* Deferred.succeed(release, undefined)

      yield* Deferred.await(closed)

      expect((yield* service.get(scope)).proposal?.id).toBe(proposal.id)

      const dismiss = service.update({
        ...scope,
        version: view.version,
        change: { _tag: 'Dismiss', id: proposal.id },
      })

      yield* dismiss

      expect(yield* dismiss.pipe(Effect.flip)).toMatchObject({ reason: 'Busy' })
      expect(yield* service.get(scope)).toMatchObject({ proposal: null, decisions: [] })
      expect(secondary.requests).toHaveLength(1)
    }),
  ))

test('only a fresh grant can replace an expired draft when project memory is re-enabled', () =>
  run(
    Effect.gen(function* () {
      const launched = Deferred.makeUnsafe<void>()
      const release = Deferred.makeUnsafe<void>()

      const stale = () =>
        Stream.fromEffectDrain(
          Deferred.succeed(launched, undefined).pipe(Effect.andThen(Deferred.await(release))),
        ).pipe(Stream.concat(calls(() => toolCall('decide', 'stale', draft))()))

      const updated = { choice: 'Only round values for display.' }

      const { turn, enable, main, threads, pending, scope, secondary } = yield* setup([
        propose,
        stop,
        calls(() => toolCall('decide', 'original', draft)),
        stale,
        calls(() => toolCall('decide', 'fresh', updated)),
        stop,
      ])

      yield* turn()

      expect(main.requestAt(0).tools.map(({ name }) => name)).not.toContain('decide')
      expect(resultOf(main.requestAt(1), 'suggest')?.outcome).toMatchObject({ _tag: 'Failed' })

      yield* enable

      const running = yield* turn().pipe(Effect.forkScoped)

      yield* Deferred.await(launched)

      const configure = (version: string, enabled: boolean) =>
        threads.memory.update({
          project: scope.project,
          version,
          change: { _tag: 'Configure', policy: { ...privateMemory, enabled } },
        })

      const off = yield* configure('initial', false)

      yield* configure(off.version, true)

      yield* Deferred.succeed(release, undefined)

      yield* Fiber.join(running)

      expect(resultOf(main.requestAt(3), 'original')?.outcome).toMatchObject({ _tag: 'Completed' })
      expect(resultOf(main.requestAt(4), 'stale')?.outcome).toMatchObject({ _tag: 'Failed' })
      expect(resultOf(main.requestAt(5), 'fresh')?.outcome).toMatchObject({ _tag: 'Completed' })

      expect(yield* pending).toMatchObject({
        proposal: { ...updated, author: 'Agent' },
        decisions: [],
      })

      expect(secondary.requests).toEqual([])
      expect(JSON.stringify(main.requests)).not.toContain(draft.choice)
    }),
  ))
