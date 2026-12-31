import { ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect, Layer } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { Component } from 'effect/ui'
import { BrowserHost } from 'effect/ui/html'

import { AnswerThreadQuestion } from '../answer-question.ts'
import { QuestionCardNoDeps } from './QuestionCard.ts'

const card = QuestionCardNoDeps.pipe(
  Component.provide(AnswerThreadQuestion.toLayer(({ inputId }) => Effect.succeed(inputId))),
)

BrowserHost.mount(
  card,
  {
    id: ThreadId.make('form'),
    toolCallId: ToolCallId.make('ask'),
    questions: [
      {
        question: 'Where should rounding happen?',
        field: 'SingleChoice',
        options: [{ label: 'After tax' }, { label: 'Per line' }],
      },
      {
        question: 'Which cases need tests?',
        field: 'MultipleChoice',
        options: [{ label: 'Zero' }, { label: 'Refund' }],
      },
    ],
    live: true,
  },
  document.body,
).pipe(Layer.provide(FetchHttpClient.layer), Layer.launch, Effect.runFork)
