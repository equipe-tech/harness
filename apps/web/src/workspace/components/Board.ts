import { ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Questions } from '@harness/contracts/question'
import type { Question } from '@harness/contracts/question'
import { ThreadBoard } from '@harness/contracts/thread-board'
import { WorkerProfile } from '@harness/contracts/worker-profile'
import { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect, Schema, Stream } from 'effect'
import { Subscription, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { boardGraph, branchHeight, mergeHeight } from '../board-graph.ts'
import type { BoardRow, Rail } from '../board-graph.ts'
import { boardLanes, lanesNeedingUser } from '../board-lanes.ts'
import type { BoardLane, LaneState } from '../board-lanes.ts'
import { stepName } from '../board-step.ts'
import { counted } from '../count-label.ts'
import { BoardWatch } from '../services/BoardWatch.ts'
import { activityAge } from '../thread-summary.ts'

const BoardQuestion = Schema.Struct({
  toolCallId: ToolCallId,
  questions: Questions,
  active: Schema.Natural,
  choices: Schema.Array(Schema.String),
})

const BoardProps = Schema.Struct({
  id: ThreadId,
  workers: Schema.Array(ThreadSummary),
  profiles: Schema.Array(WorkerProfile),
  now: Schema.NullOr(Schema.Number),
  question: Schema.optionalKey(BoardQuestion),
})

const BoardMessage = UiSchema.TaggedEnum({
  ReceivedBoard: { board: ThreadBoard },
  FailedBoard: {},
  RetriedBoard: {},
  ToggledEarlier: {},
  ClickedWorker: { id: ThreadId },
  ClickedOption: { toolCallId: ToolCallId, question: Schema.Natural, label: Schema.String },
})

const BoardEvents = UiSchema.TaggedEnum({
  OpenedWorker: { id: ThreadId },
  PickedOption: { toolCallId: ToolCallId, question: Schema.Natural, label: Schema.String },
})

type H = Html.H<typeof BoardMessage.Type>

type Props = typeof BoardProps.Type

const recentLanes = 4

const stateLabels: Record<LaneState, string> = {
  Asks: 'Asks',
  Failed: 'Failed',
  Working: 'Working',
  Planned: 'Planned',
  NeedsUser: 'Needs your OK',
  Done: 'Done',
}

const questionTitle = 'This thread'

const questionLane = ({ question }: Props): BoardLane | undefined =>
  question && {
    key: `question-${question.toolCallId}`,
    title: question.questions[question.active]?.header ?? questionTitle,
    state: 'Asks',
    order: -1,
  }

const railView = (h: H, { track, above, below }: Rail, at: number | undefined) => [
  above &&
    h.span
      .key(`above-${track}`)
      .class('board-rail')
      .attrs({
        'data-half': 'above',
        'data-track': String(track),
        'data-tone': above,
        'data-at-node': track === at ? '' : undefined,
      }),
  below &&
    h.span
      .key(`below-${track}`)
      .class('board-rail')
      .attrs({
        'data-half': 'below',
        'data-track': String(track),
        'data-tone': below,
        'data-at-node': track === at ? '' : undefined,
      }),
]

const laneMark = (h: H, state: LaneState) => {
  if (state === 'Done') {
    return icon(h, 'check')
  }

  return state === 'Failed' ? icon(h, 'close') : undefined
}

const node = (h: H, track: number, state: LaneState | 'Now' | 'Earlier') =>
  h.span
    .class('board-node')
    .attrs({ 'data-track': String(track), 'data-state': state, 'aria-hidden': 'true' })
    .children(state === 'Now' || state === 'Earlier' ? undefined : laneMark(h, state))

const gutter = (h: H, { rails }: BoardRow, at?: number) =>
  h.span
    .class('board-gutter')
    .attr('aria-hidden', 'true')
    .children(rails.flatMap((rail) => railView(h, rail, at)))

const curves = (h: H, row: Extract<BoardRow, { _tag: 'Now' | 'Merge' }>, height: number) =>
  row.curves.length > 0 &&
  h.svg
    .class('board-curves')
    .attrs({
      width: '120',
      height: String(height),
      viewBox: `0 0 120 ${height}`,
      'aria-hidden': 'true',
    })
    .children(
      row.curves.map(({ track, tone, path }) =>
        h.path.key(String(track)).attrs({ d: path, 'data-tone': tone }),
      ),
    )

const changes = (h: H, { activity }: BoardLane) =>
  activity !== undefined &&
  activity.files > 0 &&
  h.span
    .class('board-changes')
    .children(
      activity.added > 0 && h.span.class('diff-added').children(`+${activity.added}`),
      activity.removed > 0 && h.span.class('diff-removed').children(`−${activity.removed}`),
      h.span.children(counted(activity.files, 'file')),
    )

const laneTitle = (h: H, { title, state, worker }: BoardLane) => [
  h.span.class('visually-hidden').children(`${stateLabels[state]}: `),
  worker
    ? h.button
        .class('board-title truncate')
        .attrs({ type: 'button', title })
        .on('click', BoardMessage.ClickedWorker({ id: worker.id }))
        .children(title)
    : h.span.class('board-title truncate').attr('title', title).children(title),
]

const age = (at: number | null | undefined, now: number | null) =>
  typeof at === 'number' && now !== null ? activityAge(at, now) : undefined

const laneTime = ({ state, worker }: BoardLane, now: number | null) =>
  worker && age(state === 'Working' ? worker.runStartedAt : worker.lastActivityAt, now)

const heading = (h: H, lane: BoardLane, now: number | null) => {
  const time = laneTime(lane, now)
  const asks = lane.state === 'Asks'

  return h.div
    .class('board-heading')
    .children(
      laneTitle(h, lane),
      lane.state === 'Working' && changes(h, lane),
      lane.state === 'NeedsUser' && h.span.class('board-chip board-chip-ask').children('your OK'),
      lane.state === 'Failed' && h.span.class('board-chip board-chip-failed').children('failed'),
      asks &&
        h.span
          .class('board-chip board-chip-ask')
          .children(time === undefined ? 'asks' : `asks · ${time}`),
      !asks && time !== undefined && h.span.class('board-time').children(time),
    )
}

const step = (h: H, { activity }: BoardLane) =>
  activity?.step &&
  h.div
    .class('board-step')
    .children(
      h.span.class('board-chip').children(stepName(activity.step)),
      activity.step.target !== '' &&
        h.code.class('truncate').attr('title', activity.step.target).children(activity.step.target),
    )

const outcome = (h: H, lane: BoardLane) => {
  const report = lane.activity?.report
  const edited = changes(h, lane)

  return (
    (edited || report) &&
    h.div
      .class('board-outcome')
      .children(edited, report && h.span.class('truncate').attr('title', report).children(report))
  )
}

const optionList = (
  h: H,
  question: Question,
  { toolCallId, active, choices }: typeof BoardQuestion.Type,
) =>
  question.options.length > 0 &&
  h.div
    .class('board-options')
    .attrs({
      role: question.field === 'MultipleChoice' ? 'group' : 'radiogroup',
      'aria-label': question.question,
    })
    .children(
      question.options.map(({ label, description }, index) => {
        const chosen = choices.includes(label)

        return h.button
          .key(label)
          .class('board-option')
          .attrs({
            type: 'button',
            role: question.field === 'MultipleChoice' ? 'checkbox' : 'radio',
            'aria-checked': `${chosen}`,
            'data-chosen': `${chosen}`,
          })
          .on('click', BoardMessage.ClickedOption({ toolCallId, question: active, label }))
          .children(
            h.span
              .class('question-marker')
              .attr('aria-hidden', 'true')
              .children(chosen ? icon(h, 'check') : String(index + 1)),
            h.span
              .class('board-option-text')
              .children(
                label,
                description !== undefined &&
                  h.span.class('board-option-description').children(description),
              ),
          )
      }),
    )

const asking = (h: H, lane: BoardLane, { question: pending }: Props) => {
  if (lane.worker) {
    const text = lane.activity?.question

    return text !== undefined && h.p.class('board-question').children(text)
  }

  const question = pending?.questions[pending.active]

  return (
    pending &&
    question && [
      h.p.class('board-question').children(question.question),
      optionList(h, question, pending),
    ]
  )
}

const laneDetail = (h: H, lane: BoardLane, props: Props) => {
  switch (lane.state) {
    case 'Asks':
      return asking(h, lane, props)
    case 'Working':
    case 'Failed':
      return step(h, lane)
    case 'Done':
      return outcome(h, lane)
    case 'Planned':
    case 'NeedsUser':
      return undefined
  }
}

const rowView = (h: H, row: BoardRow, props: Props) => {
  const item = h.li.key(row.key).class('board-row').attr('data-row', row._tag)

  switch (row._tag) {
    case 'Earlier':
      return item.children(
        gutter(h, row),
        node(h, 0, 'Earlier'),
        h.button
          .class('board-earlier')
          .attr('type', 'button')
          .on('click', BoardMessage.ToggledEarlier())
          .children(`${row.count} earlier`),
      )
    case 'Now':
      return item.children(
        gutter(h, row),
        curves(h, row, branchHeight),
        node(h, 0, 'Now'),
        h.span.class('board-now').children(h.span.children(h.span.children('Now'))),
      )
    case 'Merge':
      return item.attr('aria-hidden', 'true').children(gutter(h, row), curves(h, row, mergeHeight))
    case 'Lane':
      return item
        .attr('data-state', row.lane.state)
        .children(
          gutter(h, row, row.track),
          node(h, row.track, row.lane.state),
          h.div
            .class('board-lane')
            .children(heading(h, row.lane, props.now), laneDetail(h, row.lane, props)),
        )
  }
}

const needText = ({ title, state }: BoardLane) =>
  state === 'Asks' ? `${title} asks` : `${title}: your OK`

const needs = (h: H, lanes: ReadonlyArray<BoardLane>) =>
  lanes.length > 0 &&
  h.ul
    .class('board-needs')
    .attr('aria-label', 'Needs you')
    .children(
      lanes.map((lane) =>
        h.li
          .key(lane.key)
          .children(h.span.class('board-need-mark').attr('aria-hidden', 'true'), needText(lane)),
      ),
    )

const boardView = (h: H, props: Props, board: ThreadBoard, showsEarlier: boolean) => {
  const lanes = boardLanes(board, props.workers, props.profiles)
  const question = questionLane(props)
  const done = lanes.filter(({ state }) => state === 'Done').length
  const earlier = showsEarlier || done <= recentLanes + 1 ? 0 : done - recentLanes
  const graph = boardGraph(lanes, question, earlier)
  const { plan } = board

  if (lanes.length === 0 && question === undefined) {
    return h.p.class('board-empty').children('Work that this thread splits up appears here.')
  }

  return [
    h.header
      .class('board-header')
      .children(
        plan && h.h2.children(plan.title),
        plan?.summary !== undefined && h.p.children(plan.summary),
        needs(h, [...(question ? [question] : []), ...lanesNeedingUser(lanes)]),
      ),
    h.ol
      .class('board-graph')
      .attrs({ 'aria-label': 'Work', 'data-tracks': String(graph.tracks) })
      .children(graph.rows.map((row) => rowView(h, row, props))),
  ]
}

export const Board = Html.component({
  name: 'Board',
  props: BoardProps,
  model: Schema.Struct({
    board: Schema.NullOr(ThreadBoard),
    failed: Schema.Boolean,
    attempt: Schema.Natural,
    earlier: Schema.Boolean,
  }),
  message: BoardMessage,
  events: BoardEvents,
  restore: false,
}).make({
  init: () => ({ board: null, failed: false, attempt: 0, earlier: false }),
  subscriptions: ({ props, model }) => [
    Subscription.make('thread-board', [props.id, model.attempt], ([id]) =>
      Stream.unwrap(Effect.map(BoardWatch, (watch) => watch(id))).pipe(
        Stream.map((board) => BoardMessage.ReceivedBoard({ board })),
        Stream.catch(() => Stream.make(BoardMessage.FailedBoard())),
      ),
    ),
  ],
  update: {
    ReceivedBoard: ($, { board }) =>
      board.id === $.props.id ? $.evolve({ board, failed: false }) : $.model,
    FailedBoard: ($) => $.evolve({ failed: true }),
    RetriedBoard: ($) => $.evolve({ failed: false, attempt: (attempt) => attempt + 1 }),
    ToggledEarlier: ($) => $.evolve({ earlier: true }),
    ClickedWorker: ($, { id }) => $.emit(BoardEvents.OpenedWorker({ id })),
    ClickedOption: ($, { toolCallId, question, label }) =>
      $.emit(BoardEvents.PickedOption({ toolCallId, question, label })),
  },
  view: (h, { board, failed, earlier }) =>
    h.section
      .class('board')
      .attr('aria-label', 'Board')
      .children(
        failed &&
          h.div
            .class('board-alert')
            .attr('role', 'alert')
            .children(
              'Board updates stopped.',
              h.button
                .class(buttonClass({ variant: 'secondary', size: 'xs' }))
                .attr('type', 'button')
                .on('click', BoardMessage.RetriedBoard())
                .children('Try again'),
            ),
        board && boardView(h, h.props, board, earlier),
      ),
})
