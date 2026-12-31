import { expect, test } from 'bun:test'

import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import { residentDatabaseWorkers, threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { privateMemory } from '@harness/contracts/memory'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import {
  runtimeToolDefinitions,
  ThreadCatalog,
  threadCatalogLayer,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Layer, Option, Stream } from 'effect'

import {
  assistantText,
  calls,
  responseEnded,
  scriptedProvider,
  toolCall,
  withOtherProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { readObserverReport } from './observer-usage.ts'
import {
  capture,
  nextSuggestion,
  resultOf,
  reviewProvider,
  run,
  serve,
  tagged,
  threadProject,
} from './scenario.test-utils.ts'
import { refreshUsageIndex } from './usage-history.ts'
import { makeUsageIndex } from './usage-index.ts'
import { makeWorkspaceDecisions } from './workspace-decisions.ts'

const first = { choice: 'Round each item first.', instead: null, why: null }
const replacement = { choice: 'Round only the total.', instead: null, why: null }
const privateNote = 'Use the private ledger nickname.'
const quote = 'Keep the current rounding convention.'
const observer = { enabled: true, model: 'stub-claude', thinking: 'low' }
const usage = { input: 400, output: 20, cacheRead: 0, cacheWrite: 0 }
const models = withOtherProvider.map((model) => ({ ...model, contextWindow: 64_000 }))

const conversationGate = () => ({
  waiting: Deferred.makeUnsafe<void>(),
  send: Deferred.makeUnsafe<ThreadId>(),
})

const answerWith = (gate: ReturnType<typeof conversationGate>, id: string, text: string) => () =>
  Stream.unwrap(
    Deferred.succeed(gate.waiting, undefined).pipe(
      Effect.andThen(Deferred.await(gate.send)),
      Effect.map((worker) =>
        Stream.make(toolCall('message_worker', id, { worker, text }), responseEnded('ToolUse')),
      ),
    ),
  )

const measured = (stopReason: 'ToolUse' | 'Stop') => ({ ...responseEnded(stopReason), usage })

const ask = (id: string, question: string) => () =>
  Stream.make(toolCall('ask', id, { questions: [{ question }] }), measured('ToolUse'))

const initialApprovalObserver = reviewProvider(
  scriptedProvider(
    [
      () =>
        Stream.make(
          assistantText(
            JSON.stringify({
              proposal: { ...first, operation: 'Add', target: null, sequence: 2, quote },
            }),
          ),
          measured('Stop'),
        ),
      () => Stream.make(assistantText('{"proposal":null}'), measured('Stop')),
    ],
    models,
  ),
)

const checkGuidance = (
  request: ModelRequest,
  topic: string,
  choice: string,
  characters: number,
) => {
  const notes = request.messages.flatMap((message) =>
    message._tag === 'RunNote' && message.memory ? [message] : [],
  )

  expect(notes).toHaveLength(1)
  expect(request.messages[0]).toEqual(notes[0])
  expect(notes[0]?.text).toContain(`"topic":"${topic}","text":"${choice}"`)
  expect(JSON.stringify(request.messages).split(choice)).toHaveLength(2)

  expect(request.memory).toMatchObject({
    preferences: 0,
    decisions: 1,
    decisionCharacters: characters,
  })
}

const checkUsage = Effect.fnUntraced(function* (
  database: string,
  worker: ThreadId,
  history: ReadonlyArray<ThreadEvent>,
  requests: ReadonlyArray<ModelRequest>,
) {
  const completed = tagged(history, 'ResponseEnded')

  expect(completed.map(({ responseId }) => responseId)).toEqual(
    requests.map(({ responseId }) => responseId),
  )

  expect(completed.map(({ decisionCharacters }) => decisionCharacters)).toEqual([
    100,
    100,
    99,
    undefined,
    99,
    undefined,
  ])

  const withoutGuidance = Option.getOrThrow(Option.fromUndefinedOr(completed[3]))

  expect(
    completed.map(
      (response, i) => response.promptCharacters - (requests[i]?.memory?.characters ?? 0),
    ),
  ).toEqual(Array.from({ length: 6 }, () => withoutGuidance.promptCharacters))

  const index = yield* makeUsageIndex(`${database}.usage`)
  const refresh = refreshUsageIndex(index, { database, folders: [] })

  const report = readObserverReport(index, worker).pipe(
    Effect.provide(threadDatabaseReader(database)),
  )

  yield* refresh

  const indexed = yield* report

  expect(indexed).toMatchObject({
    observer: { responses: 0 },
    guidance: { responses: 4, tokens: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0 } },
    total: { responses: 6, tokens: { input: 2400, output: 120, cacheRead: 0, cacheWrite: 0 } },
  })

  yield* refresh

  expect(yield* report).toEqual(indexed)
})

const workerDecisions = Effect.fnUntraced(function* ({
  database,
  directory,
  cwd: project,
  id,
}: Effect.Success<typeof threadProject>) {
  const catalog = yield* Layer.build(threadCatalogLayer(database, 'Resident'))
  const threads = Context.get(catalog, ThreadCatalog)
  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
  const ledger = yield* QuotaLedger.pipe(Effect.provide(QuotaLedger.discard))

  const decisions = yield* makeWorkspaceDecisions(
    threads.decisions,
    yield* initialApprovalObserver,
    ledger,
  )

  const scope = { project, thread: id }
  const decideGate = conversationGate()
  const revokeGate = conversationGate()
  const restoreGate = conversationGate()
  const retireGate = conversationGate()
  const workerStarted = Deferred.makeUnsafe<ModelRequest>()
  const coordinatorContinued = Deferred.makeUnsafe<ModelRequest>()

  const scripts: Parameters<typeof scriptedProvider>[0] = [
    () => Stream.make(assistantText('Ready for review.'), responseEnded()),
    calls(() => toolCall('delegate', 'review', { task: 'Review the work.' })),
    (request) =>
      Stream.fromEffect(Deferred.succeed(workerStarted, request)).pipe(
        Stream.drain,
        Stream.concat(
          Stream.make(
            toolCall('decide', 'refused', {
              choice: 'Always use a fresh estimate.',
              instead: null,
              why: null,
            }),
            measured('ToolUse'),
          ),
        ),
      ),
    ask('before-replacement', 'Can I check the totals?'),
    answerWith(decideGate, 'after-replacement', 'Check the totals.'),
    ask('before-revocation', 'Can I check the rows?'),
    answerWith(revokeGate, 'after-revocation', 'Check the rows.'),
    ask('before-restoration', 'Can I check the columns?'),
    answerWith(restoreGate, 'after-restoration', 'Check the columns.'),
    ask('before-retirement', 'Can I finish the review?'),
    answerWith(retireGate, 'after-retirement', 'Finish the review.'),
    () => Stream.make(assistantText('Review complete.'), measured('Stop')),
    capture(coordinatorContinued),
  ]

  const main = scriptedProvider(scripts, models)

  const { loop } = yield* runtimeToolDefinitions(
    database,
    models,
    undefined,
    undefined,
    decisions.decide,
  )

  const execution = yield* serve(database, main, directory, {
    catalog: Layer.succeedContext(catalog),
    loop,
    observe: decisions.observe,
  })

  const submit = (key: string, text: string) =>
    execution.submit({ id, inputId: InputId.make(key), text })

  const setMemory = (version: string, enabled: boolean) =>
    threads.memory.update({
      project,
      version,
      change: { _tag: 'Configure', policy: { ...privateMemory, enabled } },
    })

  const saved = yield* threads.memory.update({
    project,
    version: 'initial',
    change: {
      _tag: 'Save',
      id: null,
      note: { kind: 'Preference', topic: 'Ledger', text: privateNote, source: null },
    },
  })

  yield* decisions.service.configure({ version: 'initial', observer })

  yield* submit('source', quote)

  const proposed = yield* nextSuggestion(decisions, scope)

  const proposal = Option.getOrThrow(Option.fromNullOr(proposed.proposal))

  expect(proposed.decisions).toEqual([])
  expect(proposal).toMatchObject({ operation: 'Add', ...first })

  const approved = yield* decisions.service.update({
    ...scope,
    version: proposed.version,
    change: { _tag: 'Accept', id: proposal.id, text: first },
  })

  expect(approved.decisions).toMatchObject([{ number: 1, retired: false, ...first }])

  yield* submit('delegate-review', 'Delegate a review.')

  const initial = yield* Deferred.await(workerStarted)

  const worker = initial.threadId

  expect(worker).not.toBe(id)
  expect(Option.getOrThrow(yield* threads.find(worker))).toMatchObject({ coordinator: id })

  expect(
    yield* decisions.service
      .update({
        project,
        thread: worker,
        version: approved.version,
        change: { _tag: 'Retire', number: 1 },
      })
      .pipe(Effect.flip),
  ).toMatchObject({ reason: 'NotFound' })

  expect(initial.tools.map(({ name }) => name)).not.toContain('decide')

  expect(initial.messages.at(-1)).toMatchObject({
    _tag: 'UserMessage',
    text: 'Review the work.',
  })

  checkGuidance(initial, 'D1', first.choice, 100)

  yield* Deferred.await(decideGate.waiting)

  const changed = yield* decisions.service.update({
    ...scope,
    version: approved.version,
    change: { _tag: 'Replace', number: 1, text: replacement },
  })

  expect(changed.decisions).toMatchObject([
    { number: 2, replaces: 1, retired: false, ...replacement },
    { number: 1, retired: true, ...first },
  ])

  yield* Deferred.succeed(decideGate.send, worker)

  yield* Deferred.await(revokeGate.waiting)

  const disabled = yield* setMemory(saved.version, false)

  yield* Deferred.succeed(revokeGate.send, worker)

  yield* Deferred.await(restoreGate.waiting)

  yield* setMemory(disabled.version, true)

  yield* Deferred.succeed(restoreGate.send, worker)

  yield* Deferred.await(retireGate.waiting)

  const restored = yield* decisions.service.get(scope)

  expect(restored.decisions).toMatchObject([
    { number: 2, retired: false },
    { number: 1, retired: true },
  ])

  yield* decisions.service.update({
    ...scope,
    version: restored.version,
    change: { _tag: 'Retire', number: 2 },
  })

  yield* Deferred.succeed(retireGate.send, worker)

  const finished = yield* Deferred.await(coordinatorContinued)

  const requests = main.requests.filter(({ threadId }) => threadId === worker)
  const history = yield* store.read(worker)

  expect(resultOf(finished, 'after-retirement')?.outcome).toMatchObject({
    _tag: 'Completed',
    content: expect.stringContaining('Review complete.'),
  })

  expect(requests.map(({ runId }) => runId)).toEqual(Array.from({ length: 6 }, () => initial.runId))

  const requestAt = (i: number) => Option.getOrThrow(Option.fromUndefinedOr(requests[i]))
  const unchanged = requestAt(1)
  const replaced = requestAt(2)
  const revoked = requestAt(3)
  const resumed = requestAt(4)
  const retired = requestAt(5)

  expect(unchanged.messages.slice(0, initial.messages.length)).toEqual([...initial.messages])
  expect(resultOf(unchanged, 'refused')?.outcome).toMatchObject({ _tag: 'Failed' })

  checkGuidance(unchanged, 'D1', first.choice, 100)

  checkGuidance(replaced, 'D2', replacement.choice, 99)

  checkGuidance(resumed, 'D2', replacement.choice, 99)

  expect([revoked.memory, retired.memory]).toEqual([undefined, undefined])

  expect([
    resultOf(replaced, 'before-replacement')?.outcome,
    resultOf(revoked, 'before-revocation')?.outcome,
    resultOf(resumed, 'before-restoration')?.outcome,
    resultOf(retired, 'before-retirement')?.outcome,
  ]).toEqual([
    { _tag: 'Completed', content: 'Check the totals.' },
    { _tag: 'Completed', content: 'Check the rows.' },
    { _tag: 'Completed', content: 'Check the columns.' },
    { _tag: 'Completed', content: 'Finish the review.' },
  ])

  expect(
    JSON.stringify([replaced.messages, revoked.messages, resumed.messages, retired.messages]),
  ).not.toContain(first.choice)

  expect(JSON.stringify([revoked.messages, retired.messages])).not.toContain(replacement.choice)
  expect(JSON.stringify(main.requestAt(1).messages)).toContain(privateNote)
  expect(JSON.stringify(requests)).not.toContain(privateNote)

  expect(JSON.stringify(requests.map(({ systemPrompt }) => systemPrompt))).not.toMatch(
    /Round each item first|Round only the total/u,
  )

  const logs = JSON.stringify([history, yield* store.read(id)])

  expect(logs).not.toMatch(
    /Round each item first|Round only the total|Use the private ledger nickname/u,
  )

  expect((yield* decisions.service.get(scope)).decisions).toMatchObject([
    { number: 2, retired: true, ...replacement },
    { number: 1, retired: true, ...first },
  ])

  yield* checkUsage(database, worker, history, requests)
})

test('a delegated worker keeps only current approved decisions through its questions and replies', () =>
  run(
    Effect.flatMap(threadProject, (fixture) =>
      workerDecisions(fixture).pipe(Effect.provide(residentDatabaseWorkers(fixture.database))),
    ),
  ))
