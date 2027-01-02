import type { ThreadId } from '@harness/contracts/ids'
import { answerLine, isAnswered } from '@harness/contracts/question'
import type { TimelineEntry } from '@harness/contracts/workspace-rpc'
import type { HttpClient } from 'effect/http'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

import { visualPreview } from './VisualPreview.ts'

type Answer = Extract<TimelineEntry, { _tag: 'Answer' }>

const heading = ({ questions, reply }: Answer, worker: boolean) => {
  const who = worker ? 'The coordinator' : 'You'

  if (reply._tag !== 'Dismissed') {
    return `${who} answered`
  }

  return `${who} dismissed ${questions.length === 1 ? 'the question' : 'the questions'}`
}

const searched = ['data-thread-find-text', ''] as const

const pair = <M>(
  h: Html.H<M>,
  index: number,
  question: string,
  answer: string | undefined,
  previews: View.Input<M, HttpClient.HttpClient> = false,
) =>
  h.div
    .key(String(index))
    .class('answer-pair')
    .children(
      h.dt
        .class('answer-question')
        .attr(...searched)
        .children(question),
      answer === undefined
        ? h.dd
            .class('answer-text answer-skipped')
            .attr(...searched)
            .children('Skipped')
        : h.dd
            .class('answer-text')
            .attr(...searched)
            .children(answer),
      previews,
    )

const questionRows = <M>(h: Html.H<M>, questions: Answer['questions']) =>
  questions.map((question, index) =>
    h.div
      .key(String(index))
      .class('answer-pair')
      .children(
        h.dt
          .class('answer-question')
          .attr(...searched)
          .children(question),
      ),
  )

const chosenPreviews = <M>(
  h: Html.H<M>,
  thread: ThreadId,
  { sequence, previews }: Answer,
  index: number,
) => {
  const chosen = previews?.[index] ?? []

  return (
    chosen.length > 0 &&
    h.dd
      .class('answer-previews')
      .children(
        chosen.map((preview, choice) =>
          visualPreview(h, thread, `answer-${sequence}-${index}-${choice}`, preview),
        ),
      )
  )
}

const pairs = <M>(h: Html.H<M>, thread: ThreadId, entry: Answer) => {
  const { questions, reply } = entry

  switch (reply._tag) {
    case 'Answered':
      return questions.map((question, index) => {
        const answer = reply.answers[index]

        return pair(
          h,
          index,
          question,
          answer !== undefined && isAnswered(answer) ? answerLine(answer) : undefined,
          chosenPreviews(h, thread, entry, index),
        )
      })
    case 'Dismissed':
      return questionRows(h, questions)
    case 'Text':
      return questions.length === 1
        ? [pair(h, 0, questions[0] ?? '', reply.text)]
        : [
            ...questionRows(h, questions),
            h.div
              .key('reply')
              .class('answer-pair')
              .children(
                h.dd
                  .class('answer-text')
                  .attr(...searched)
                  .children(reply.text),
              ),
          ]
  }
}

export const answerCard = <M>(h: Html.H<M>, thread: ThreadId, answer: Answer, worker: boolean) =>
  h.section
    .key(`answer-${answer.sequence}`)
    .class('answer-card')
    .attrs({ 'aria-label': 'Answers', 'data-entry': String(answer.sequence) })
    .children(
      h.p
        .class('answer-heading')
        .children(
          icon(h, answer.reply._tag === 'Dismissed' ? 'close' : 'check'),
          heading(answer, worker),
        ),
      h.dl.class('answer-pairs').children(...pairs(h, thread, answer)),
    )
