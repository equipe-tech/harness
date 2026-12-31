import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { InputId, ResponseId, RunId, ToolCallId } from '@harness/contracts/ids'
import { privateMemory } from '@harness/contracts/memory'
import { DecisionProposal } from '@harness/contracts/project-decisions'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { accepted, ended, fixture, queued, run, runId } from './thread-lifecycle.fixture.ts'

const observer = { enabled: true, model: 'observer', thinking: 'low' }
const project = '/project'
const toolCallId = ToolCallId.make('provider-call')
const text = { choice: 'Round invoices after summing.', instead: null, why: null }

const call = {
  _tag: 'ItemCompleted',
  runId,
  responseId: ResponseId.make('response'),
  item: { _tag: 'ToolCall', name: 'decide', toolCallId, arguments: {} },
} as const

const completed = {
  _tag: 'ToolCallFinished',
  runId,
  toolCallId,
  outcome: { _tag: 'Completed', content: 'Proposed for review' },
} as const

const required = Effect.fromNullishOr

const start = Effect.gen(function* () {
  const context = yield* fixture
  const { store, id, catalog } = context

  yield* catalog.decisions.configure({ version: 'initial', observer })

  yield* store.appendBatch(id, [queued, accepted])

  const append = (event: ThreadEventData) => store.append(id, event)

  const finish = (event: ThreadEventData = ended) =>
    append(event).pipe(Effect.filterOrFail((saved) => saved._tag === 'RunEnded'))

  const stage = () =>
    append(call).pipe(
      Effect.andThen(catalog.decisions.agentDraft(id, runId, toolCallId)),
      Effect.flatMap(required),
    )

  return {
    ...context,
    decisions: catalog.decisions,
    append,
    finish,
    stage,
    scope: { project, thread: id },
  }
})

test('an edited agent choice keeps the tool citation and its author after the source is deleted', () =>
  run(
    Effect.gen(function* () {
      const { id, filename, peer, catalog, decisions, append, finish, stage, scope } = yield* start

      const receipt = yield* stage()

      expect(receipt.sequence).toBe(3)

      yield* append(completed)

      const end = yield* finish()

      const pending = yield* decisions
        .agentProposal(id, end, { ...receipt, ...text })
        .pipe(Effect.flatMap(required))

      expect(pending.proposal).toMatchObject({
        operation: 'Add',
        target: null,
        author: 'Agent',
        quote: null,
        source: { thread: id, sequence: 4, revision: 0 },
      })

      expect(pending.proposal.id).not.toBe(toolCallId)

      const view = yield* decisions.read(scope, pending)
      const edited = { ...text, choice: 'Sum invoice lines before rounding the total.' }

      expect(view.proposal).toEqual(pending.proposal)

      yield* decisions.update(
        {
          ...scope,
          version: view.version,
          change: { _tag: 'Accept', id: pending.proposal.id, text: edited },
        },
        pending,
      )

      expect((yield* decisions.read(scope)).decisions).toMatchObject([
        { number: 1, ...edited, author: 'Agent', source: { thread: id, sequence: 4, revision: 0 } },
      ])

      expect((yield* catalog.memory.evidence({ ...scope, sequence: 4 })).events[0]?.source).toEqual(
        { thread: id, sequence: 4, revision: 0 },
      )

      const other = yield* peer()

      yield* catalog.deletions.remove(id, yield* catalog.deletions.snapshot(id), null)

      expect((yield* decisions.read({ project, thread: other })).decisions).toMatchObject([
        { number: 1, ...edited, author: 'Agent', source: null },
      ])

      using db = new Database(filename, { readonly: true })

      expect(db.query('SELECT id FROM decision_observations').all()).toEqual([])
    }),
  ))

test('a call receipt requires an empty argument object on a decide item in the active run', () =>
  run(
    Effect.gen(function* () {
      const { id, decisions, append, finish } = yield* start

      yield* append({ ...call, item: { ...call.item, arguments: { choice: 'Private draft' } } })

      expect(yield* decisions.agentDraft(id, runId, toolCallId)).toBeUndefined()

      yield* append({ ...call, item: { ...call.item, arguments: '{}' } })

      expect(yield* decisions.agentDraft(id, runId, toolCallId)).toBeUndefined()

      yield* append({ ...call, item: { ...call.item, name: 'other' } })

      expect(yield* decisions.agentDraft(id, runId, toolCallId)).toBeUndefined()

      yield* append(call)

      expect(yield* decisions.agentDraft(id, RunId.make('another-run'), toolCallId)).toBeUndefined()

      yield* append(completed)

      yield* finish()

      expect(yield* decisions.agentDraft(id, runId, toolCallId)).toBeUndefined()
    }),
  ))

test.each([
  ['a later queued human input', { ...queued, inputId: InputId.make('late') }],
  [
    'a later human answer',
    { _tag: 'QuestionAnswered', runId, toolCallId, inputId: InputId.make('answer'), text: 'Yes' },
  ],
  ['a different run stopping', { _tag: 'RunEnded', runId: RunId.make('other') }],
] as const)('an agent draft expires after %s', (_, event) =>
  run(
    Effect.gen(function* () {
      const { id, decisions, append, finish, stage } = yield* start
      const receipt = yield* stage()

      yield* append(event)

      expect(yield* decisions.agentDraft(id, runId, toolCallId)).toBeUndefined()

      yield* append(completed)

      expect(
        yield* decisions.agentProposal(id, yield* finish(), { ...receipt, ...text }),
      ).toBeUndefined()
    }),
  ),
)

test('proposals require a successful matching call and the latest recorded successful run end', () =>
  run(
    Effect.gen(function* () {
      const { id, decisions, append, finish, stage } = yield* start
      const receipt = yield* stage()
      const draft = { ...receipt, ...text }

      yield* append({ ...completed, toolCallId: ToolCallId.make('other-call') })

      yield* append({ ...completed, outcome: { _tag: 'Failed', message: 'Invalid draft' } })

      const failed = yield* finish()

      expect(yield* decisions.agentProposal(id, failed, draft)).toBeUndefined()

      yield* append(call)

      const current = yield* decisions
        .agentDraft(id, runId, toolCallId)
        .pipe(Effect.flatMap(required))

      const validDraft = { ...current, ...text }

      yield* append(completed)

      const waiting = yield* finish({ ...ended, waits: [{ id: 1, runId }] })
      const { waits: _, ...forged } = waiting

      expect(yield* decisions.agentProposal(id, forged, validDraft)).toBeUndefined()
      expect(yield* decisions.agentProposal(id, waiting, validDraft)).toBeUndefined()

      yield* append(call)

      const last = yield* decisions.agentDraft(id, runId, toolCallId).pipe(Effect.flatMap(required))

      yield* append(completed)

      const end = yield* finish()

      yield* append({ ...queued, inputId: InputId.make('new-run') })

      expect(yield* decisions.agentProposal(id, end, { ...last, ...text })).toBeUndefined()
    }),
  ))

test('a draft survives only automatic continuations of the waiting turn', () =>
  run(
    Effect.gen(function* () {
      const { id, decisions, append, finish, stage } = yield* start
      const draft = { ...(yield* stage()), ...text }

      yield* append(completed)

      const wait = yield* finish({ ...ended, waits: [{ runId, id: 1 }] })

      expect(yield* decisions.agentProposal(id, wait, draft)).toBeUndefined()

      const resume = RunId.make('continued')
      const inputId = InputId.make('resume')

      yield* append({ ...queued, text: '', inputId, continuation: true })

      yield* append({ ...accepted, inputId, runId: resume })

      const end = yield* finish({ ...ended, runId: resume })

      expect(yield* decisions.agentProposal(id, end, draft)).toMatchObject({
        through: 8,
        proposal: { author: 'Agent', ...text, source: { thread: id, sequence: 4, revision: 0 } },
      })

      const other = yield* finish()

      expect(yield* decisions.agentProposal(id, other, draft)).toBeUndefined()
    }),
  ))

test('another run cannot publish an earlier receipt without a background wait', () =>
  run(
    Effect.gen(function* () {
      const { id, decisions, append, finish, stage } = yield* start
      const draft = { ...(yield* stage()), ...text }

      yield* append(completed)

      const end = yield* finish({ ...ended, runId: RunId.make('other') })

      expect(yield* decisions.agentProposal(id, end, draft)).toBeUndefined()
    }),
  ))

test('an agent receipt is bound to its thread and history revision', () =>
  run(
    Effect.gen(function* () {
      const { filename, id, decisions, peer, store, append, finish, stage } = yield* start
      const receipt = yield* stage()
      const other = yield* peer()

      yield* store.appendBatch(other, [queued, accepted, call, completed])

      const endOther = yield* store
        .append(other, ended)
        .pipe(Effect.filterOrFail((event) => event._tag === 'RunEnded'))

      expect(
        yield* decisions.agentProposal(other, endOther, { ...receipt, ...text }),
      ).toBeUndefined()

      using db = new Database(filename)

      db.run('UPDATE thread_events SET payload = payload WHERE thread_id = ? AND sequence = 1', [
        id,
      ])

      yield* append(completed)

      expect(
        yield* decisions.agentProposal(id, yield* finish(), { ...receipt, ...text }),
      ).toBeUndefined()
    }),
  ))

test('revoking and restoring project consent invalidates a draft, without retroactive receipts', () =>
  run(
    Effect.gen(function* () {
      const { id, catalog, decisions, append, finish, stage } = yield* start
      const { memory } = catalog
      const receipt = yield* stage()

      const disabled = yield* memory.update({
        project,
        version: 'initial',
        change: { _tag: 'Configure', policy: { ...privateMemory, enabled: false } },
      })

      expect(yield* decisions.agentDraft(id, runId, toolCallId)).toBeUndefined()

      yield* TestClock.setTime(10)

      yield* memory.update({
        project,
        version: disabled.version,
        change: { _tag: 'Configure', policy: privateMemory },
      })

      expect(yield* decisions.agentDraft(id, runId, toolCallId)).toBeUndefined()

      yield* append(completed)

      expect(
        yield* decisions.agentProposal(id, yield* finish(), { ...receipt, ...text }),
      ).toBeUndefined()
    }),
  ))

test('an agent choice does not duplicate a standing observer decision', () =>
  run(
    Effect.gen(function* () {
      const { id, peer, store, decisions, append, finish, stage } = yield* start
      const other = yield* peer()

      yield* store.appendBatch(other, [queued, accepted])

      const endOther = yield* store.append(other, ended)
      const scope = { project, thread: other }
      const { version } = yield* decisions.read(scope)

      const human = {
        ...text,
        id: 'observed-user-decision',
        operation: 'Add',
        target: null,
        quote: queued.text,
        source: { thread: other, sequence: 2, revision: 0 },
      } satisfies DecisionProposal

      const receipt = yield* stage()

      yield* decisions.update(
        { ...scope, version, change: { _tag: 'Accept', id: human.id, text } },
        { project, version, through: endOther.sequence, proposal: human },
      )

      expect((yield* decisions.read(scope)).decisions[0]?.author).toBeUndefined()

      const nextCall = ToolCallId.make('next-call')

      yield* append({ ...call, item: { ...call.item, toolCallId: nextCall } })

      const fresh = yield* decisions.agentDraft(id, runId, nextCall).pipe(Effect.flatMap(required))

      yield* append({ ...completed, toolCallId: nextCall })

      const end = yield* finish()

      expect(
        yield* decisions.agentProposal(id, end, {
          ...receipt,
          ...text,
          choice: 'Use a different rule.',
        }),
      ).toBeUndefined()

      expect(
        yield* decisions.agentProposal(id, end, { ...fresh, ...text, why: 'Match the export.' }),
      ).toBeUndefined()

      expect((yield* decisions.observation(id, end))?.messages).toEqual([
        { sequence: 2, text: 'Next', questions: [] },
      ])

      expect(
        yield* decisions.agentProposal(id, end, {
          ...fresh,
          ...text,
          choice: 'Use a different rule.',
        }),
      ).toMatchObject({
        proposal: { author: 'Agent', choice: 'Use a different rule.' },
      })
    }),
  ))

test('proposal provenance distinguishes required human quotes from agent-only adds', () => {
  const allowed = Schema.is(DecisionProposal)

  const proposal = {
    ...text,
    id: 'proposal',
    operation: 'Add',
    target: null,
    source: { thread: 'thread', sequence: 1, revision: 0 },
  }

  expect(allowed({ ...proposal, quote: 'Round once.' })).toBe(true)
  expect(allowed({ ...proposal, author: 'User', quote: 'Round once.' })).toBe(true)
  expect(allowed({ ...proposal, quote: '' })).toBe(false)
  expect(allowed({ ...proposal, author: 'User', quote: null })).toBe(false)
  expect(allowed({ ...proposal, author: 'Agent', quote: null })).toBe(true)
  expect(allowed({ ...proposal, author: 'Agent', quote: 'Round once.' })).toBe(false)

  expect(
    allowed({ ...proposal, author: 'Agent', quote: null, operation: 'Retire', target: 1 }),
  ).toBe(false)

  expect(allowed({ ...proposal, author: 'Agent', quote: null, source: null })).toBe(false)
})
