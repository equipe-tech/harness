import { answerLine, isAnswered } from '@harness/contracts/question'
import type { TimelineEntry } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

type Answer = Extract<TimelineEntry, { _tag: 'Answer' }>

const heading = ({ questions, reply }: Answer, worker: boolean) => {
  const who = worker ? 'The coordinator' : 'You'

  if (reply._tag !== 'Dismissed') {
    return `${who} answered`
  }

  return `${who} dismissed ${questions.length === 1 ? 'the question' : 'the questions'}`
}

const pair = <M>(h: Html.H<M>, index: number, question: string, answer: string | undefined) =>
  h.div
    .key(String(index))
    .class('answer-pair')
    .children(
      h.dt.class('answer-question').children(question),
      answer === undefined
        ? h.dd.class('answer-text answer-skipped').children('Skipped')
        : h.dd.class('answer-text').children(answer),
    )

const pairs = <M>(h: Html.H<M>, { questions, reply }: Answer) => {
  switch (reply._tag) {
    case 'Answered':
      return questions.map((question, index) => {
        const answer = reply.answers[index]

        return pair(
          h,
          index,
          question,
          answer !== undefined && isAnswered(answer) ? answerLine(answer) : undefined,
        )
      })
    case 'Dismissed':
      return questions.map((question, index) =>
        h.div
          .key(String(index))
          .class('answer-pair')
          .children(h.dt.class('answer-question').children(question)),
      )
    case 'Text':
      return questions.length === 1
        ? [pair(h, 0, questions[0] ?? '', reply.text)]
        : [
            ...questions.map((question, index) =>
              h.div
                .key(String(index))
                .class('answer-pair')
                .children(h.dt.class('answer-question').children(question)),
            ),
            h.div
              .key('reply')
              .class('answer-pair')
              .children(h.dd.class('answer-text').children(reply.text)),
          ]
  }
}

export const answerCard = <M>(h: Html.H<M>, answer: Answer, worker: boolean) =>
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
      h.dl.class('answer-pairs').children(...pairs(h, answer)),
    )
