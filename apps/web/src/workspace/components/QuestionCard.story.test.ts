import { expect, test } from 'bun:test'

import { InputId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { Question } from '@harness/contracts/question'
import { threadInputLength, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Story } from 'effect/ui/testing'

import {
  AnswerThreadQuestion,
  QuestionCardEvents,
  QuestionCardMessage,
  QuestionCardNoDeps,
} from './QuestionCard.ts'

const id = ThreadId.make('thread-question')
const toolCallId = ToolCallId.make('ask-form')

const questions: ReadonlyArray<Question> = [
  {
    header: 'Rounding',
    question: 'Where should rounding happen?',
    field: 'SingleChoice',
    options: [{ label: 'After tax' }, { label: 'Per line' }],
  },
  {
    header: 'Coverage',
    question: 'Which cases need tests?',
    field: 'MultipleChoice',
    options: [{ label: 'Zero' }, { label: 'Refund' }, { label: 'Discount' }],
  },
  { header: 'Name', question: 'What is the test called?', field: 'ShortText', options: [] },
]

const sentInput = Schema.decodeUnknownSync(Schema.Struct({ inputId: InputId }))

const submitted = ({ pending }: Pick<ReturnType<typeof start>, 'pending'>) =>
  QuestionCardEvents.Submitted(sentInput(pending.at(-1)?.command.args))

const refused = QuestionCardEvents.Settled({ accepted: false })

const start = (live = true) =>
  Story.start(QuestionCardNoDeps, {
    id,
    toolCallId,
    questions,
    live,
  })

type QuestionStory = ReturnType<typeof start>

const press = (story: QuestionStory, newInputId: string) =>
  story.send(QuestionCardMessage.PressedPrimary({ newInputId: InputId.make(newInputId) }))

const sent = (story: QuestionStory) => {
  story.emitted(submitted(story)).expectExact(AnswerThreadQuestion)

  return story.pending.at(-1)?.command.args
}

test('sends own text in place of a single choice and choices in option order', () => {
  const story = start()

  story.send(QuestionCardMessage.PickedOption({ label: 'Per line' }))

  story.send(QuestionCardMessage.EditedText({ text: '  Once at the end  ' }))

  press(story, 'unused')

  story.send(QuestionCardMessage.PressedDigit({ digit: 3 }))

  story.send(QuestionCardMessage.PressedDigit({ digit: 1 }))

  story.send(QuestionCardMessage.PressedDigit({ digit: 9 }))

  press(story, 'unused')

  expect(story.pending).toEqual([])

  story.send(QuestionCardMessage.PickedTab({ index: 0 }))

  story.send(QuestionCardMessage.PickedTab({ index: 2 }))

  story.send(QuestionCardMessage.EditedText({ text: 'rounds once' }))

  story.send(QuestionCardMessage.EditedText({ text: '   ' }))

  story.send(QuestionCardMessage.PickedTab({ index: 1 }))

  story.send(QuestionCardMessage.PressedDigit({ digit: 2 }))

  story.send(QuestionCardMessage.PressedDigit({ digit: 2 }))

  press(story, 'unused')

  expect(story.pending).toEqual([])

  story.send(QuestionCardMessage.EditedText({ text: 'rounds once' }))

  press(story, 'answer')

  expect(sent(story)).toEqual({
    id,
    inputId: InputId.make('answer'),
    toolCallId,
    questions,
    reply: {
      _tag: 'Answered',
      answers: [
        { choices: [], text: 'Once at the end' },
        { choices: ['Zero', 'Discount'] },
        { choices: [], text: 'rounds once' },
      ],
    },
  })
})

test('keeps one input ID for a retried answer and a new one after a dismissal', () => {
  const story = start()

  story.send(QuestionCardMessage.PickedTab({ index: 2 }))

  story.send(QuestionCardMessage.EditedText({ text: 'rounds once' }))

  press(story, 'first')

  const first = sent(story)

  story.fail(AnswerThreadQuestion, new WorkspaceError({ reason: 'Unavailable' })).emitted(refused)

  press(story, 'second')

  const retried = sent(story)

  story.fail(AnswerThreadQuestion, new WorkspaceError({ reason: 'Unavailable' })).emitted(refused)

  story.send(QuestionCardMessage.PressedDismiss({ newInputId: InputId.make('dismiss') }))

  const dismissed = sent(story)

  story.fail(AnswerThreadQuestion, new WorkspaceError({ reason: 'Unavailable' })).emitted(refused)

  press(story, 'third')

  const answered = sent(story)

  expect([first, retried, dismissed, answered]).toMatchObject([
    { inputId: 'first' },
    { inputId: 'first' },
    { inputId: 'dismiss', reply: { _tag: 'Dismissed' } },
    { inputId: 'third' },
  ])
})

test('submits a form whose last question is skipped', () => {
  const story = start()

  story.send(QuestionCardMessage.PickedOption({ label: 'After tax' }))

  story.send(QuestionCardMessage.PickedTab({ index: 2 }))

  press(story, 'answer')

  expect(sent(story)).toMatchObject({
    reply: {
      _tag: 'Answered',
      answers: [{ choices: ['After tax'] }, { choices: [] }, { choices: [] }],
    },
  })
})

test('sends nothing while the answers exceed the input limit together', () => {
  const story = start()

  story.send(QuestionCardMessage.PickedTab({ index: 2 }))

  story.send(QuestionCardMessage.EditedText({ text: 'x'.repeat(threadInputLength) }))

  press(story, 'answer')

  expect(story.pending).toEqual([])

  story.send(QuestionCardMessage.EditedText({ text: 'x'.repeat(threadInputLength - 200) }))

  press(story, 'answer')

  sent(story)
})

test('sends nothing while the question is not live', () => {
  const story = start(false)

  story.send(QuestionCardMessage.PickedTab({ index: 2 }))

  story.send(QuestionCardMessage.EditedText({ text: 'rounds once' }))

  press(story, 'answer')

  story.send(QuestionCardMessage.PressedDismiss({ newInputId: InputId.make('dismiss') }))

  expect(story.pending).toEqual([])
})

test('preserves the form on a failed dismissal and offers checkout repair only for folder errors', () => {
  const field = HtmlLocator.role('textbox')
  const dismiss = HtmlLocator.role('button', { name: 'Dismiss' })
  const recovery = HtmlLocator.role('group', { name: 'Checkout recovery' })

  const view = HtmlScene.start(QuestionCardNoDeps, {
    id,
    toolCallId,
    questions: questions.slice(-1),
    live: true,
  })
    .type(field, 'Keep my answer')
    .click(dismiss)

  view
    .emitted(submitted(view))
    .expect(HtmlLocator.role('button', { name: 'Dismissing…' }))
    .toBeDisabled()

  const request = view.pending.at(-1)?.command.args

  view
    .fail(AnswerThreadQuestion, new WorkspaceError({ reason: 'WorktreeMissing' }))
    .emitted(refused)
    .expect(recovery)
    .toExist()
    .expect(field)
    .toHaveValue('Keep my answer')
    .expectNone()
    .click(dismiss)

  view.emitted(submitted(view)).expectExact(AnswerThreadQuestion)

  expect(view.pending.at(-1)?.command.args).toEqual(request)

  view
    .fail(AnswerThreadQuestion, new WorkspaceError({ reason: 'ModelUnavailable' }))
    .emitted(refused)
    .expect(recovery)
    .toBeAbsent()
    .expect(HtmlLocator.role('alert'))
    .toExist()
    .click(HtmlLocator.role('button', { name: 'Submit' }))

  view
    .emitted(submitted(view))
    .fail(AnswerThreadQuestion, new WorkspaceError({ reason: 'WorkingDirectoryMissing' }))
    .emitted(refused)
    .expect(recovery)
    .toExist()
    .expect(field)
    .toHaveValue('Keep my answer')
})
