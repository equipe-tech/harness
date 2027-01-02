import { Effect, Queue, Schema, Stream } from 'effect'
import { Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { ownEntry } from '../inherited-entries.ts'
import { isTimelineNavigating } from '../timeline-glide.ts'
import { isNearTimelineEnd } from '../timeline-scroll.ts'
import { trackTurnJumps } from '../turn-jump.ts'
import { contentPadding, turnsInView, watchTurns } from '../turns-in-view.ts'

const Questions = Schema.Array(
  Schema.Struct({ turn: Schema.Number, sequence: Schema.Number, text: Schema.String }),
)

const Jump = Schema.Struct({ question: Schema.Number, count: Schema.Number })

const JumpToQuestionProps = Schema.Struct({ questions: Questions })

const JumpToQuestionModel = Schema.Struct({
  question: Schema.NullOr(Schema.Number),
  open: Schema.Boolean,
  jump: Schema.NullOr(Jump),
})

const JumpToQuestionMessage = UiSchema.TaggedEnum({
  PassedQuestion: { question: Schema.Number },
  ReturnedToQuestion: {},
  ClickedJump: {},
})

const questionsByTurn = (questions: typeof Questions.Type) =>
  new Map(questions.map(({ turn, sequence }) => [turn, sequence]))

const passedQuestion = (timeline: HTMLElement, questions: ReadonlyMap<number, number>) => {
  const inView = isNearTimelineEnd(timeline) ? undefined : turnsInView(timeline)
  const question = inView && questions.get(inView.first)

  if (question === undefined) {
    return undefined
  }

  const start = timeline.getBoundingClientRect().top + contentPadding(timeline).start
  const node = timeline.querySelector(`[data-entry="${question}"]${ownEntry}`)

  return node !== null && node.getBoundingClientRect().bottom > start ? undefined : question
}

const TrackQuestion = Mount.makeStream(
  'TrackQuestion',
  { args: { questions: Questions, jump: Schema.NullOr(Jump) } },
  (control: HTMLElement, initial, changes) =>
    Stream.callback<typeof JumpToQuestionMessage.Type>((queue) =>
      Effect.gen(function* () {
        const timeline = control.parentElement?.querySelector<HTMLElement>(':scope > .timeline')

        if (timeline === null || timeline === undefined) {
          return
        }

        let questions = questionsByTurn(initial.questions)
        let jumped = initial.jump?.count ?? 0
        let reported: number | undefined

        const report = () => {
          if (isTimelineNavigating(timeline)) {
            return
          }

          const question = passedQuestion(timeline, questions)

          if (question === reported) {
            return
          }

          reported = question

          Queue.offerUnsafe(
            queue,
            question === undefined
              ? JumpToQuestionMessage.ReturnedToQuestion()
              : JumpToQuestionMessage.PassedQuestion({ question }),
          )
        }

        const listening = new AbortController()
        const { signal } = listening
        const jumpToTurn = trackTurnJumps(timeline, signal)
        const scheduleReport = watchTurns(timeline, signal, report)

        timeline.addEventListener('scrollend', scheduleReport, { signal })

        control.addEventListener('mousedown', (event) => event.preventDefault(), { signal })

        control.addEventListener(
          'click',
          () => {
            if (control.contains(control.ownerDocument.activeElement)) {
              timeline.focus({ preventScroll: true })
            }
          },
          { capture: true, signal },
        )

        yield* Effect.addFinalizer(() => Effect.sync(() => listening.abort()))

        yield* Stream.runForEach(changes, ({ questions: latest, jump }) =>
          Effect.sync(() => {
            questions = questionsByTurn(latest)

            if (jump === null || jump.count === jumped) {
              scheduleReport()

              return
            }

            jumped = jump.count

            reported = undefined

            jumpToTurn(jump.question)
          }),
        ).pipe(Effect.forkScoped)
      }),
    ),
)

export const JumpToQuestion = Html.component({
  name: 'JumpToQuestion',
  props: JumpToQuestionProps,
  model: JumpToQuestionModel,
  message: JumpToQuestionMessage,
}).make({
  init: () => ({ question: null, open: false, jump: null }),
  update: {
    PassedQuestion: ($, { question }) => $.evolve({ question, open: true }),
    ReturnedToQuestion: ($) => $.evolve({ open: false }),
    ClickedJump: ($) => {
      const { question } = $.model

      return question === null
        ? $.model
        : $.evolve({
            open: false,
            jump: (jump) => ({ question, count: (jump?.count ?? 0) + 1 }),
          })
    },
  },
  view: (h, { question, open, jump }) => {
    const { questions } = h.props
    const text = questions.find(({ sequence }) => sequence === question)?.text

    return h.div
      .class('jump-question')
      .attrs({ 'data-open': open ? '' : undefined, inert: open ? undefined : '' })
      .onMount(TrackQuestion({ questions, jump }))
      .children(
        text !== undefined &&
          h.button
            .class(`jump-question-button ${buttonClass({ variant: 'secondary', size: 'xs' })}`)
            .attrs({ type: 'button', 'aria-label': `Jump to question: ${text}` })
            .on('click', JumpToQuestionMessage.ClickedJump())
            .children(icon(h, 'chevronUp'), h.span.class('jump-question-text').children(text)),
      )
  },
})
