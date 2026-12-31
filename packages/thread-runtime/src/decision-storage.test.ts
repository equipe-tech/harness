import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import type {
  DecisionProposal,
  DecisionText,
  DecisionUpdate,
} from '@harness/contracts/project-decisions'
import { Effect } from 'effect'

import { accepted, ended, fixture, queued, run } from './thread-lifecycle.fixture.ts'

const observer = { enabled: true, model: 'observer', thinking: 'low' }
const project = '/project'
const text = { choice: 'Round once', instead: null, why: null }
const invoices = { ...text, appliesWhen: 'On invoices' }
const receipts = { ...text, appliesWhen: 'On receipts' }

type Suggestion = Pick<DecisionProposal, 'id' | 'operation' | 'target'> & DecisionText

const reviewFixture = Effect.gen(function* () {
  const { filename, catalog, id: thread, store } = yield* fixture
  const { decisions } = catalog
  const scope = { project, thread }

  yield* decisions.configure({ version: 'initial', observer })

  yield* store.appendBatch(thread, [queued, accepted, ended])

  const read = decisions.read(scope)

  const accept = Effect.fnUntraced(function* (suggestion: Suggestion, approved: DecisionText) {
    const { id } = suggestion
    const { version } = yield* read
    const proposal = { ...suggestion, source: { thread, sequence: 2, revision: 0 }, quote: 'Next' }

    yield* decisions.observed({
      id,
      thread,
      project,
      model: observer.model,
      thinking: observer.thinking,
      outcome: 'Suggested',
      askedAt: 0,
      at: 0,
      duration: 0,
      usage: null,
    })

    return yield* decisions.update(
      { ...scope, version, change: { _tag: 'Accept', id, text: approved } },
      { proposal, project, version, through: 3 },
    )
  })

  const add = (id: string, suggested: DecisionText, approved: DecisionText = suggested) =>
    accept({ id, operation: 'Add', target: null, ...suggested }, approved)

  const update = Effect.fnUntraced(function* (change: DecisionUpdate['change']) {
    const { version } = yield* read

    return yield* decisions.update({ ...scope, version, change })
  })

  const reviews = () => {
    using db = new Database(filename, { readonly: true })

    return db.query('SELECT id, review FROM decision_observations ORDER BY sequence').all()
  }

  return { accept, add, update, read, reviews }
})

test('approval preserves omitted scope and counts only explicit changes as edits', () =>
  run(
    Effect.gen(function* () {
      const { accept, add, read, reviews } = yield* reviewFixture

      yield* add('initial', invoices, text)

      yield* accept(
        { ...text, why: 'Avoid drift', id: 'old-replacement', operation: 'Replace', target: 1 },
        { ...text, why: 'Avoid drift' },
      )

      const preserved = yield* read

      expect(preserved.decisions).toMatchObject([
        { number: 2, appliesWhen: 'On invoices', why: 'Avoid drift', replaces: 1 },
        { number: 1, appliesWhen: 'On invoices', retired: true },
      ])

      yield* accept(
        { ...receipts, id: 'scope-removal', operation: 'Replace', target: 2 },
        { ...text, appliesWhen: null },
      )

      expect((yield* read).decisions).toMatchObject([
        { number: 3, appliesWhen: null, replaces: 2 },
        { number: 2, appliesWhen: 'On invoices', retired: true },
        { number: 1, appliesWhen: 'On invoices', retired: true },
      ])

      expect(reviews()).toEqual([
        { id: 'initial', review: 'Approved' },
        { id: 'old-replacement', review: 'Approved' },
        { id: 'scope-removal', review: 'Edited' },
      ])
    }),
  ))

test('approval with an omitted scope honors the scope removal that the observer proposed', () =>
  run(
    Effect.gen(function* () {
      const { accept, add, read, reviews } = yield* reviewFixture

      yield* add('initial', invoices)

      yield* accept(
        { ...text, appliesWhen: null, id: 'unscoped', operation: 'Replace', target: 1 },
        text,
      )

      expect((yield* read).decisions).toMatchObject([
        { number: 2, appliesWhen: null, retired: false, replaces: 1 },
        { number: 1, appliesWhen: 'On invoices', retired: true },
      ])

      expect(reviews()).toEqual([
        { id: 'initial', review: 'Approved' },
        { id: 'unscoped', review: 'Approved' },
      ])
    }),
  ))

test('identical choices coexist by scope but repeat within the same scope', () =>
  run(
    Effect.gen(function* () {
      const { add, read, reviews } = yield* reviewFixture

      yield* add('invoices', invoices)

      yield* add('receipts', receipts)

      yield* add('unscoped', text, { ...text, appliesWhen: null })

      expect(yield* Effect.flip(add('repeated-unscoped', text))).toMatchObject({
        reason: 'InvalidInput',
      })

      const duplicate = add('repeated-invoices', { ...invoices, why: 'Avoid drift' })

      expect(yield* Effect.flip(duplicate)).toMatchObject({
        reason: 'InvalidInput',
      })

      expect((yield* read).decisions).toMatchObject([
        { number: 3, appliesWhen: null },
        { number: 2, appliesWhen: 'On receipts' },
        { number: 1, appliesWhen: 'On invoices' },
      ])

      expect(reviews()).toEqual([
        { id: 'invoices', review: 'Approved' },
        { id: 'receipts', review: 'Approved' },
        { id: 'unscoped', review: 'Approved' },
        { id: 'repeated-unscoped', review: null },
        { id: 'repeated-invoices', review: null },
      ])
    }),
  ))

test('manual edits preserve omitted scope, accept scope-only changes and reject no-ops', () =>
  run(
    Effect.gen(function* () {
      const { add, update, read } = yield* reviewFixture

      const replace = (number: number, text: DecisionText) =>
        update({ _tag: 'Replace', number, text })

      yield* add('initial', invoices)

      expect(yield* Effect.flip(replace(1, text))).toMatchObject({ reason: 'InvalidInput' })

      const edited = { ...text, why: 'Avoid drift' }

      yield* replace(1, edited)

      yield* replace(2, { ...edited, appliesWhen: 'On receipts' })

      yield* replace(3, { ...edited, appliesWhen: null })

      expect(yield* Effect.flip(replace(4, edited))).toMatchObject({ reason: 'InvalidInput' })

      expect((yield* read).decisions).toMatchObject([
        { number: 4, appliesWhen: null, retired: false, replaces: 3 },
        { number: 3, appliesWhen: 'On receipts', retired: true, replaces: 2 },
        { number: 2, appliesWhen: 'On invoices', retired: true, replaces: 1 },
        { number: 1, appliesWhen: 'On invoices', retired: true, replaces: null },
      ])
    }),
  ))
