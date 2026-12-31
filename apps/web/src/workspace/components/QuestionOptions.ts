import type { ThreadId } from '@harness/contracts/ids'
import { takesFreeText } from '@harness/contracts/question'
import type { Question } from '@harness/contracts/question'
import { threadInputLength } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

import { blankDraft } from '../question-draft.ts'
import type { QuestionDraft } from '../question-draft.ts'
import { optionPreview, optionPreviews } from './VisualPreview.ts'

type OptionMessages<M> = {
  readonly picked: (label: string) => M
  readonly pointed: (label: string) => M
  readonly edited: (text: string) => M
  readonly answerKeydown: (key: Html.KeyPayload) => M | undefined
}

type OptionList = {
  readonly thread: ThreadId
  readonly index: number
  readonly question: Question
  readonly draft: QuestionDraft
  readonly sending: boolean
  readonly pointed: string | null
  readonly docked: boolean
}

type Option = Question['options'][number]

const previewed = ({ options }: Question) => options.some(({ preview }) => preview !== undefined)

const tilesPreviews = (question: Question) =>
  previewed(question) && question.previewSize === 'Small'

export const splitsPreviews = (question: Question) =>
  previewed(question) && question.previewSize !== 'Small'

const shownOption = (
  { options }: Question,
  { choices }: QuestionDraft,
  pointed: string | null,
): Option | undefined =>
  options.find(({ label }) => label === pointed) ??
  options.find(({ label }) => choices.includes(label)) ??
  options.find(({ preview }) => preview !== undefined)

export const previewAt = (
  questions: ReadonlyArray<Question>,
  drafts: ReadonlyArray<QuestionDraft>,
  index: number,
  pointed: string | null,
) => {
  const question = questions[index]

  return question !== undefined && splitsPreviews(question)
    ? (shownOption(question, drafts[index] ?? blankDraft, pointed)?.label ?? null)
    : null
}

const marker = <M>(h: Html.H<M>, chosen: boolean, number: number) =>
  h.span
    .class('question-marker')
    .attr('aria-hidden', 'true')
    .children(chosen ? icon(h, 'check') : String(number))

const caption = <M>(
  h: Html.H<M>,
  { label, description }: Option,
  chosen: boolean,
  number: number,
) => [
  marker(h, chosen, number),
  h.span
    .class('question-option-text')
    .children(
      h.span.class('question-option-label').children(label),
      description !== undefined &&
        h.span.class('question-option-description').children(description),
    ),
]

const previewScope = ({ index, question }: OptionList) => `option-${index}-${question.question}`

const optionButton = <M>(
  h: Html.H<M>,
  messages: OptionMessages<M>,
  list: OptionList,
  option: Option,
  index: number,
) => {
  const { question, draft, sending } = list
  const { label } = option
  const chosen = draft.choices.includes(label)
  const split = splitsPreviews(question)
  const shown = split && shownOption(question, draft, list.pointed) === option

  const button = h.button
    .key(label)
    .class('question-option')
    .attrs({
      type: 'button',
      role: question.field === 'MultipleChoice' ? 'checkbox' : 'radio',
      'aria-checked': `${chosen}`,
      'data-chosen': `${chosen}`,
      'data-shown': shown ? '' : undefined,
    })
    .disabled(sending)
    .on('click', messages.picked(label))
    .children(caption(h, option, chosen, index + 1))

  return split
    ? button.on('pointerenter', messages.pointed(label)).on('focus', messages.pointed(label))
    : button
}

const optionTile = <M>(
  h: Html.H<M>,
  messages: OptionMessages<M>,
  list: OptionList,
  option: Option,
  index: number,
) =>
  h.div
    .key(option.label)
    .class('question-tile')
    .attr('data-chosen', `${list.draft.choices.includes(option.label)}`)
    .children(
      optionPreview(h, list.thread, previewScope(list), option).attr('inert', ''),
      optionButton(h, messages, list, option, index),
    )

const otherField = <M>(
  h: Html.H<M>,
  messages: OptionMessages<M>,
  { question, draft, sending }: OptionList,
) => {
  const other = draft.text.trim() !== ''

  return (
    takesFreeText(question) &&
    h.label
      .key('other')
      .class('question-option question-other')
      .attr('data-chosen', `${other}`)
      .children(
        marker(h, other, question.options.length + 1),
        h.input
          .attrs({
            type: 'text',
            placeholder: 'Type something…',
            'aria-label': 'Your own answer',
            maxlength: String(threadInputLength),
            readonly: sending ? '' : undefined,
          })
          .value(draft.text)
          .on('input', ({ value }) => messages.edited(value))
          .on('keydown', messages.answerKeydown, { preventDefault: true }),
      )
  )
}

const splitView = <M>(h: Html.H<M>, messages: OptionMessages<M>, list: OptionList) => {
  const { thread, question, draft, pointed, docked } = list

  return [
    h.div.class('question-list').children(
      question.options.map((option, index) => optionButton(h, messages, list, option, index)),
      otherField(h, messages, list),
    ),
    !docked &&
      optionPreviews(
        h,
        thread,
        previewScope(list),
        question,
        shownOption(question, draft, pointed),
      ),
  ]
}

const layoutClass = (question: Question, docked: boolean) => [
  'question-options',
  tilesPreviews(question) && 'question-tiles',
  splitsPreviews(question) && !docked && 'question-split',
]

export const questionOptions = <M>(h: Html.H<M>, messages: OptionMessages<M>, list: OptionList) => {
  const { question, docked } = list

  const options = h.div
    .key(previewScope(list))
    .class(...layoutClass(question, docked))
    .attrs({
      role: question.field === 'MultipleChoice' ? 'group' : 'radiogroup',
      'aria-labelledby': h.id('question-text'),
      'data-tiles': tilesPreviews(question) ? String(question.options.length) : undefined,
    })

  if (splitsPreviews(question)) {
    return options.children(splitView(h, messages, list))
  }

  const entry = tilesPreviews(question) ? optionTile<M> : optionButton<M>

  return options.children(
    question.options.map((option, index) => entry(h, messages, list, option, index)),
    otherField(h, messages, list),
  )
}
