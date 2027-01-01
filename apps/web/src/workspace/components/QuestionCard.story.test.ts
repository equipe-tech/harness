import { expect, test } from 'bun:test'

import { InputId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { Question } from '@harness/contracts/question'
import { threadInputLength, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { HtmlCommand } from 'effect/ui/html'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator, Story } from 'effect/ui/testing'

import { AnswerThreadQuestion } from '../answer-question.ts'
import { blankDraft } from '../question-draft.ts'
import { QuestionCardEvents, QuestionCardMessage, QuestionCardNoDeps } from './QuestionCard.ts'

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

const edited = ({ active, drafts, inputId, dismissed }: QuestionStory['model']) =>
  QuestionCardEvents.Edited({ draft: { active, drafts, inputId, dismissed } })

const edit = (story: QuestionStory, message: typeof QuestionCardMessage.Type) => {
  story.send(message)

  return story.emitted(edited(story.model))
}

const press = (story: QuestionStory, newInputId: string) =>
  story.send(QuestionCardMessage.PressedPrimary({ newInputId: InputId.make(newInputId) }))

const sent = (story: QuestionStory) => {
  story.emitted(edited(story.model), submitted(story)).expectExact(AnswerThreadQuestion)

  return story.pending.at(-1)?.command.args
}

test('sends own text in place of a single choice and choices in option order', () => {
  const story = start()

  edit(story, QuestionCardMessage.PickedOption({ label: 'Per line' }))

  edit(story, QuestionCardMessage.EditedText({ text: '  Once at the end  ' }))

  press(story, 'unused').emitted(edited(story.model))

  edit(story, QuestionCardMessage.PressedDigit({ digit: 3 }))

  edit(story, QuestionCardMessage.PressedDigit({ digit: 1 }))

  story.send(QuestionCardMessage.PressedDigit({ digit: 9 }))

  press(story, 'unused').emitted(edited(story.model))

  expect(story.pending).toEqual([])

  edit(story, QuestionCardMessage.PickedTab({ index: 0 }))

  edit(story, QuestionCardMessage.PickedTab({ index: 2 }))

  edit(story, QuestionCardMessage.EditedText({ text: 'rounds once' }))

  edit(story, QuestionCardMessage.EditedText({ text: '   ' }))

  edit(story, QuestionCardMessage.PickedTab({ index: 1 }))

  edit(story, QuestionCardMessage.PressedDigit({ digit: 2 }))

  edit(story, QuestionCardMessage.PressedDigit({ digit: 2 }))

  press(story, 'unused').emitted(edited(story.model))

  expect(story.pending).toEqual([])

  edit(story, QuestionCardMessage.EditedText({ text: 'rounds once' }))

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

  edit(story, QuestionCardMessage.PickedTab({ index: 2 }))

  edit(story, QuestionCardMessage.EditedText({ text: 'rounds once' }))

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

  edit(story, QuestionCardMessage.PickedOption({ label: 'After tax' }))

  edit(story, QuestionCardMessage.PickedTab({ index: 2 }))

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

  edit(story, QuestionCardMessage.PickedTab({ index: 2 }))

  edit(story, QuestionCardMessage.EditedText({ text: 'x'.repeat(threadInputLength) }))

  press(story, 'answer')

  expect(story.pending).toEqual([])

  edit(story, QuestionCardMessage.EditedText({ text: 'x'.repeat(threadInputLength - 200) }))

  press(story, 'answer')

  sent(story)
})

test('sends nothing while the question is not live', () => {
  const story = start(false)

  edit(story, QuestionCardMessage.PickedTab({ index: 2 }))

  edit(story, QuestionCardMessage.EditedText({ text: 'rounds once' }))

  press(story, 'answer')

  story.send(QuestionCardMessage.PressedDismiss({ newInputId: InputId.make('dismiss') }))

  expect(story.pending).toEqual([])
})

test('advances from a custom option answer on Enter and keeps the text for submission', () => {
  const field = HtmlLocator.role('textbox', { name: 'Your own answer' })
  const coverage = HtmlLocator.role('tab', { name: 'Coverage' })
  const firstAnswer = 'Once per invoice'

  const drafted = (active: number, second = '', inputId: InputId | null = null) =>
    QuestionCardEvents.Edited({
      draft: {
        active,
        drafts: [
          { choices: [], text: firstAnswer },
          { choices: [], text: second },
        ],
        inputId,
        dismissed: false,
      },
    })

  const view = HtmlScene.start(QuestionCardNoDeps, {
    id,
    toolCallId,
    questions: questions.slice(0, 2),
    live: true,
  })
    .type(field, firstAnswer)
    .emitted(drafted(0))
    .keydown(field, 'Enter', { composing: true })
    .expectIgnored()
    .expectDefaultPrevented(false)
    .keydown(field, 'Enter', { shift: true })
    .expectIgnored()
    .expectDefaultPrevented(false)
    .keydown(field, 'Enter')
    .expectDefaultPrevented()
    .emitted(drafted(1))
    .expect(coverage)
    .toHaveAttribute('aria-selected', 'true')
    .expectExact(HtmlCommand.Focus)
    .resolve(HtmlCommand.Focus, { found: true })
    .type(field, 'Include refunds')
    .emitted(drafted(1, 'Include refunds'))
    .keydown(field, 'Enter')
    .expectExact(AnswerThreadQuestion)

  const args = view.pending.at(-1)?.command.args

  view.emitted(drafted(1, 'Include refunds', sentInput(args).inputId), submitted(view))

  expect(args).toMatchObject({
    reply: {
      _tag: 'Answered',
      answers: [
        { choices: [], text: 'Once per invoice' },
        { choices: [], text: 'Include refunds' },
      ],
    },
  })

  view
    .fail(AnswerThreadQuestion, new WorkspaceError({ reason: 'Unavailable' }))
    .emitted(refused)
    .keydown(field, 'Enter', { repeat: true })
    .expectIgnored()
    .expectNone()
})

const kept = (inputId: InputId | null, dismissed: boolean) =>
  QuestionCardEvents.Edited({
    draft: {
      active: 0,
      drafts: [{ choices: [], text: 'Keep my answer' }],
      inputId,
      dismissed,
    },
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
    .emitted(kept(null, false))
    .click(dismiss)

  const requested = (dismissed: boolean) =>
    kept(sentInput(view.pending.at(-1)?.command.args).inputId, dismissed)

  view
    .emitted(requested(true), submitted(view))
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

  view.emitted(requested(true), submitted(view)).expectExact(AnswerThreadQuestion)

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
    .emitted(requested(false), submitted(view))
    .fail(AnswerThreadQuestion, new WorkspaceError({ reason: 'WorkingDirectoryMissing' }))
    .emitted(refused)
    .expect(recovery)
    .toExist()
    .expect(field)
    .toHaveValue('Keep my answer')
})

test('restores an unsent answer and retries a submission interrupted by leaving with its input ID', () => {
  const saved = {
    active: 2,
    drafts: [
      { choices: ['Per line'], text: '' },
      { choices: [], text: '' },
      { choices: [], text: 'rounds once' },
    ],
    inputId: InputId.make('interrupted'),
    dismissed: false,
  }

  const story = Story.start(QuestionCardNoDeps, { id, toolCallId, questions, live: true, saved })

  press(story, 'fresh')

  expect(sent(story)).toMatchObject({
    inputId: 'interrupted',
    reply: {
      answers: [{ choices: ['Per line'] }, { choices: [] }, { choices: [], text: 'rounds once' }],
    },
  })
})

test('a proposal to dismiss keeps its preview and never sends a saved choice', () => {
  const choice = { choices: ['After tax'], text: '' }

  const props = {
    id,
    toolCallId,
    questions: questions.slice(0, 1).map((question) => ({ ...question, preview: 'The full plan' })),
    live: true,
    team: 'DismissOnly' as const,
    saved: { active: 0, drafts: [choice], inputId: null, dismissed: false },
  }

  const story = Story.start(QuestionCardNoDeps, props)

  story.send(QuestionCardMessage.PressedDigit({ digit: 2 }))

  press(story, 'approve').expectNone()

  const view = HtmlScene.start(QuestionCardNoDeps, props)
    .expect(Locator.text('The full plan'))
    .toExist()
    .expect(HtmlLocator.role('radio'))
    .toBeAbsent()
    .expect(HtmlLocator.role('textbox'))
    .toBeAbsent()
    .expect(HtmlLocator.role('button', { name: 'Submit' }))
    .toBeAbsent()
    .click(HtmlLocator.role('button', { name: 'Dismiss' }))
    .expectExact(AnswerThreadQuestion)

  const args = view.pending.at(-1)?.command.args
  const draft = { active: 0, drafts: [choice], ...sentInput(args), dismissed: true }

  view.emitted(QuestionCardEvents.Edited({ draft }), submitted(view))

  expect(args).toMatchObject({ toolCallId, reply: { _tag: 'Dismissed' } })
})

const layouts: ReadonlyArray<Question> = ['Which layout?', 'Which density?'].map((question) => ({
  question,
  field: 'SingleChoice',
  options: [
    { label: 'Default', preview: `${question} default` },
    { label: 'Tabs', preview: `${question} tabs` },
  ],
}))

const layoutCard = (docked?: string) =>
  Story.start(QuestionCardNoDeps, {
    id,
    toolCallId,
    questions: layouts,
    live: true,
    ...(docked !== undefined && { docked: { toolCallId, question: 0, option: docked } }),
  })

const changed = (option: string | null, question = 0) =>
  QuestionCardEvents.ChangedPreview({ question, option })

test('opens the shown preview beside the chat and follows the pointed option', () => {
  const closed = layoutCard()

  closed.send(QuestionCardMessage.PointedOption({ label: 'Tabs' }))

  closed.send(QuestionCardMessage.ToggledPreviewPanel()).emitted(changed('Tabs'))

  const open = layoutCard('Default')

  open.send(QuestionCardMessage.PointedOption({ label: 'Tabs' })).emitted(changed('Tabs'))

  open.send(QuestionCardMessage.ToggledPreviewPanel()).emitted(changed(null))
})

test.each([
  ['a tab', QuestionCardMessage.PickedTab({ index: 1 })],
  ['Skip', QuestionCardMessage.PressedPrimary({ newInputId: InputId.make('unused') })],
])('moves the docked preview to the next question with %s', (_name, message) => {
  const drafts = [blankDraft, blankDraft]

  layoutCard('Default')
    .send(message)
    .emitted(
      QuestionCardEvents.Edited({ draft: { active: 1, drafts, inputId: null, dismissed: false } }),
      changed('Default', 1),
    )
})
