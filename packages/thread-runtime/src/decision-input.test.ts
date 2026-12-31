import { expect, test } from 'bun:test'

import { InputId, ToolCallId } from '@harness/contracts/ids'
import { replyText } from '@harness/contracts/question'
import type { Question, QuestionReply } from '@harness/contracts/question'
import { Effect } from 'effect'

import { accepted, ended, fixture, queued, run, runId } from './thread-lifecycle.fixture.ts'

const observationFixture = Effect.gen(function* () {
  const { catalog, id, store } = yield* fixture
  const { decisions } = catalog

  yield* decisions.configure({
    version: 'initial',
    observer: { enabled: true, model: 'observer', thinking: 'low' },
  })

  const observe = Effect.gen(function* () {
    const end = yield* store
      .append(id, ended)
      .pipe(Effect.filterOrFail((event) => event._tag === 'RunEnded'))

    return yield* decisions.observation(id, end)
  })

  const message = (key: string, text: string) => {
    const inputId = InputId.make(key)

    return store.appendBatch(id, [
      { ...queued, inputId, text },
      { ...accepted, inputId },
    ])
  }

  const form = (key: string, questions: ReadonlyArray<Question>, reply: QuestionReply) => {
    const toolCallId = ToolCallId.make(key)
    const inputId = InputId.make(key)

    return store.appendBatch(id, [
      { _tag: 'QuestionAsked', runId, toolCallId, questions },
      {
        _tag: 'QuestionAnswered',
        runId,
        toolCallId,
        inputId,
        reply,
        text: replyText(questions, reply),
      },
    ])
  }

  return { observe, message, form }
})

const saveDecision = {
  project: '/project',
  version: 'decision-version',
  choice: 'Keep fixture data local.',
  replaces: null,
}

const saveQuestion = {
  question: 'Where should fixture data live?',
  field: 'ShortText',
  options: [],
  decision: true,
} as const

const answerOnlyQuestion = {
  question: 'Which runner should the project use?',
  field: 'ShortText',
  options: [],
  decision: true,
  replaces: 1,
} as const

test('observes only the answered ordinary questions in a mixed form', () =>
  run(
    Effect.gen(function* () {
      const { form, observe } = yield* observationFixture

      yield* form(
        'mixed',
        [
          saveQuestion,
          { question: 'Which naming scheme?', field: 'ShortText', options: [] },
          answerOnlyQuestion,
          {
            question: 'Which fixture types?',
            field: 'MultipleChoice',
            options: [{ label: 'CSV' }, { label: 'JSON' }],
          },
        ],
        {
          _tag: 'Answered',
          answers: [
            { choices: [], text: 'Keep fixture data local.', saveDecision },
            { choices: [] },
            { choices: [], text: 'Use the built-in runner.' },
            { choices: ['CSV', 'JSON'], text: 'Keep the original headers.' },
          ],
        },
      )

      expect((yield* observe)?.messages).toEqual([
        {
          sequence: 2,
          questions: ['Which fixture types?'],
          text: 'CSV\nJSON\nKeep the original headers.',
        },
      ])
    }),
  ))

test('keeps the latest four eligible messages when newer forms have only marked answers or are dismissed', () =>
  run(
    Effect.gen(function* () {
      const { form, message, observe } = yield* observationFixture

      for (const [key, text] of [
        ['one', 'Keep naming consistent.'],
        ['two', 'Keep labels stable.'],
        ['three', 'Document the input formats.'],
        ['four', 'Store sample data with the tests.'],
        ['five', 'Keep expected output deterministic.'],
      ] as const) {
        yield* message(key, text)
      }

      yield* form('saved', [saveQuestion], {
        _tag: 'Answered',
        answers: [{ choices: [], text: 'Keep fixture data local.', saveDecision }],
      })

      yield* form(
        'answer-only',
        [answerOnlyQuestion, { question: 'Which reporter?', field: 'ShortText', options: [] }],
        {
          _tag: 'Answered',
          answers: [{ choices: [], text: 'Use the built-in runner.' }, { choices: [] }],
        },
      )

      yield* form('dismissed', [{ question: 'Which fixtures?', field: 'ShortText', options: [] }], {
        _tag: 'Dismissed',
      })

      expect((yield* observe)?.messages).toEqual([
        { sequence: 4, questions: [], text: 'Keep labels stable.' },
        { sequence: 6, questions: [], text: 'Document the input formats.' },
        { sequence: 8, questions: [], text: 'Store sample data with the tests.' },
        { sequence: 10, questions: [], text: 'Keep expected output deterministic.' },
      ])
    }),
  ))
