import type { ThreadId } from '@harness/contracts/ids'
import { hasChoices } from '@harness/contracts/question'
import type { Question } from '@harness/contracts/question'
import { threadInputLength } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { arrivalAttributes, FocusArrival } from '../arrival-focus.ts'
import { answeredAt, proposedText } from '../question-draft.ts'
import type { QuestionDraft } from '../question-draft.ts'
import { freshInputId, QuestionCardMessage } from './question-card-message.ts'
import { questionOptions, splitsPreviews } from './QuestionOptions.ts'
import { visualPreview } from './VisualPreview.ts'

type H = Html.H<typeof QuestionCardMessage.Type>

type Props = {
  readonly id: ThreadId
  readonly inline?: boolean
  readonly arrived?: boolean
}

const optionMessages = {
  picked: (label: string) => QuestionCardMessage.PickedOption({ label }),
  pointed: (label: string) => QuestionCardMessage.PointedOption({ label }),
  edited: (text: string) => QuestionCardMessage.EditedText({ text }),
}

const questionContext = (h: H, { id }: Props, question: Question, answerable: boolean) =>
  question.preview !== undefined &&
  visualPreview(
    h,
    id,
    `question-${question.question}`,
    question.preview,
    answerable
      ? (text) => QuestionCardMessage.EditedText({ text: proposedText(question, text) })
      : undefined,
  ).class('question-context')

const previewToggle = (h: H, docked: boolean) => {
  const label = docked ? 'Close the preview panel' : 'Open the preview in the side panel'

  return h.button
    .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
    .attrs({ type: 'button', 'aria-label': label, 'aria-pressed': `${docked}` })
    .on('click', QuestionCardMessage.ToggledPreviewPanel())
    .children(icon(h, 'panelRight'))
}

const questionPrompt = (h: H, props: Props, question: Question, docked: boolean) => {
  const arrived = props.arrived === true

  const text = h.p
    .class('question-text')
    .attrs({ id: h.id('question-text'), ...arrivalAttributes(arrived) })
    .children(question.question)

  return h.div
    .class('question-prompt')
    .children(
      arrived ? text.onMount(FocusArrival({ target: 'Question' })) : text,
      question.field === 'MultipleChoice' &&
        h.p.class('question-hint').children('Choose any that apply'),
      props.inline !== true && splitsPreviews(question) && previewToggle(h, docked),
    )
}

const edited = ({ value }: { readonly value: string }) =>
  QuestionCardMessage.EditedText({ text: value })

const answerField = (
  h: H,
  props: Props,
  question: Question,
  draft: QuestionDraft,
  sending: boolean,
) => {
  const attributes = {
    placeholder: 'Your answer',
    'aria-labelledby': h.id('question-text'),
    maxlength: String(threadInputLength),
    readonly: sending ? '' : undefined,
  }

  return h.div
    .key(question.question)
    .class('question-field')
    .children(
      questionContext(h, props, question, !sending),
      question.field === 'LongText'
        ? h.textarea
            .attrs({ ...attributes, rows: '5' })
            .value(draft.text)
            .on('input', edited)
        : h.input
            .attrs({ ...attributes, type: 'text' })
            .value(draft.text)
            .on('input', edited)
            .on(
              'keydown',
              ({ key, shift, composing }) =>
                key === 'Enter' && !shift && !composing
                  ? QuestionCardMessage.PressedPrimary({ newInputId: freshInputId() })
                  : undefined,
              { preventDefault: true },
            ),
    )
}

export const questionFields = (
  h: H,
  props: Props,
  entry: { readonly question: Question; readonly draft: QuestionDraft; readonly active: number },
  state: {
    readonly sending: boolean
    readonly docked: string | undefined
    readonly pointed: string | null
  },
) => {
  const { question, draft, active } = entry
  const { docked, sending, pointed } = state
  const prompt = questionPrompt(h, props, question, docked !== undefined)

  if (!hasChoices(question)) {
    return [prompt, answerField(h, props, question, draft, sending)]
  }

  return [
    prompt,
    questionContext(h, props, question, false),
    questionOptions(h, optionMessages, {
      thread: props.id,
      index: active,
      question,
      draft,
      sending,
      pointed: docked ?? pointed,
      docked: docked !== undefined,
    }),
  ]
}

export const questionTabs = (
  h: H,
  questions: ReadonlyArray<Question>,
  drafts: ReadonlyArray<QuestionDraft>,
  active: number,
) =>
  h.div.class('question-tabs').children(
    h.div
      .class('question-tab-list')
      .attrs({ role: 'tablist', 'aria-label': 'Questions' })
      .children(
        questions.map((question, index) => {
          const answered = answeredAt(drafts, index)

          return h.button
            .key(String(index))
            .class('question-tab')
            .attrs({
              type: 'button',
              role: 'tab',
              'aria-selected': `${index === active}`,
              'data-answered': `${answered}`,
            })
            .on('click', QuestionCardMessage.PickedTab({ index }))
            .children(
              icon(h, answered ? 'circleCheck' : 'circle'),
              question.header ?? `Question ${index + 1}`,
            )
        }),
      ),
    h.span.class('question-count').children(`${active + 1} of ${questions.length}`),
  )
