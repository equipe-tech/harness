import { ThreadId } from '@harness/contracts/ids'
import { ThreadDetail } from '@harness/contracts/workspace-rpc'
import type { WorkStep } from '@harness/contracts/workspace-rpc'
import { Effect, Function, Schema } from 'effect'
import { Component, Mount, UiSchema } from 'effect/ui'
import type { View } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'
import { ReturnFocus } from '#components/ReturnFocus'
import { threadStatus } from '#components/ThreadStatus'
import { workMark } from '#components/WorkMark'
import type { WorkMarkName } from '#components/WorkMark'

import { WorkDisplay } from '../../settings/preferences.ts'
import { standaloneTool } from '../conversation-pages.ts'
import { FollowWorkSteps } from '../work-step-scroll.ts'
import { retryText, toolLabel, workDuration, workTitle } from '../work-summary.ts'
import { HistoryWindow } from './HistoryWindow.ts'
import { SentImages } from './SentImages.ts'
import { Thought } from './Thought.ts'

const Work = ThreadDetail.fields.timeline.value.cases.Work

type Tool = Extract<WorkStep, { _tag: 'Tool' }>

const prose = new Set<Tool['kind']>(['Question', 'Task', 'WorkerMessage'])

const glyph = <M>(h: Html.H<M>, kind: Tool['kind'], status: Tool['status']) =>
  status === 'Waiting' ? threadStatus(h, status) : workMark(h, kind, status === 'Running')

const changeCounts = <M>(h: Html.H<M>, { added, removed }: NonNullable<Tool['changes']>) =>
  h.span
    .class('step-changes')
    .children(
      h.span.class('step-added').children(`+${added}`),
      removed > 0 && h.span.class('step-removed').children(`−${removed}`),
    )

const stepLabel = <M>(h: Html.H<M>, verb: string, target = '', proseTarget = false) =>
  h.span.class('step-label').children(
    h.span.class('step-verb').children(verb),
    target !== '' &&
      h.span
        .class('step-target', proseTarget && 'step-prose')
        .attr('title', proseTarget ? undefined : target)
        .children(target),
  )

const duration = <M>(h: Html.H<M>, step: Tool | typeof Work.Type) => {
  const text = workDuration(step)

  return text !== undefined && h.span.class('work-duration').children(text)
}

const toolRow = <M>(h: Html.H<M>, step: Tool, { active, worker }: typeof WorkBlockProps.Type) => {
  const { verb, target, status, note } = toolLabel(step, active, worker)

  return h.li
    .key(String(step.sequence))
    .class('step')
    .attr('data-status', status)
    .children(
      h.span.class('step-glyph').children(glyph(h, step.kind, status)),
      stepLabel(h, verb, target, prose.has(step.kind)).children(
        status === 'Completed' && step.changes && changeCounts(h, step.changes),
        note !== undefined && h.span.class('step-note').children(note),
      ),
      duration(h, step),
    )
}

const noteRow = <M>(
  h: Html.H<M>,
  sequence: number,
  name: WorkMarkName,
  text: string,
  target = '',
  proseTarget = false,
) =>
  h.li
    .key(String(sequence))
    .class('step')
    .children(
      h.span.class('step-glyph').children(workMark(h, name)),
      stepLabel(h, text, target, proseTarget),
    )

const stepRow = <M>(h: Html.H<M>, step: WorkStep, props: typeof WorkBlockProps.Type) => {
  switch (step._tag) {
    case 'Tool':
      return toolRow(h, step, props)
    case 'WorkerQuestion':
      return noteRow(h, step.sequence, 'Question', 'A worker asked', step.text, true)
    case 'Thought':
      return Thought(h, {
        key: `thought-${props.thread}-${step.sequence}`,
        props: { text: step.text },
      })
    case 'Retry':
      return noteRow(h, step.sequence, 'Retry', retryText(step))
    case 'Compaction':
      return noteRow(h, step.sequence, 'Compaction', 'Compacted the history')
    case 'Instructions':
      return noteRow(h, step.sequence, 'Instructions', 'Loaded instructions', step.paths.join(', '))
  }
}

const recentStepCount = 6

const BlockView = WorkDisplay.pick(['Summary', 'Recent', 'Full'])

const ViewChoice = Schema.Struct({ display: WorkDisplay, view: BlockView })
const Choices = Schema.Record(Schema.String, ViewChoice)

const WorkViewsMessage = UiSchema.TaggedEnum({
  ChoseBlockView: { sequence: Schema.Natural, choice: ViewChoice },
})

export const WorkViews = Html.component({
  name: 'WorkViews',
  model: Schema.Struct({ choices: Choices }),
  message: WorkViewsMessage,
  shares: { schema: Choices, value: ({ model }) => model.choices, receives: ['ChoseBlockView'] },
}).make({
  init: () => ({ choices: {} }),
  update: {
    ChoseBlockView: ($, { sequence, choice }) =>
      $.evolve({ choices: (choices) => ({ ...choices, [sequence]: choice }) }),
  },
  parts: () => ({}),
})

const WorkBlockMessage = UiSchema.TaggedEnum({
  ChoseView: { view: BlockView },
})

const WorkBlockProps = Schema.Struct({
  thread: ThreadId,
  work: Work,
  active: Schema.Boolean,
  worker: Schema.Boolean,
  display: WorkDisplay,
})

type H = Html.H<typeof WorkBlockMessage.Type>

const thoughtIndices = Function.memoize((steps: ReadonlyArray<WorkStep>) =>
  steps.flatMap((step, index) => (step._tag === 'Thought' ? [index] : [])),
)

const stepsView = (h: H, props: typeof WorkBlockProps.Type, full: boolean) => {
  const { work, active } = props
  const { steps } = work
  const firstStep = full ? 0 : Math.max(0, steps.length - recentStepCount)

  const list = h.ol
    .key('steps')
    .id(h.id('work-steps'))
    .class('work-steps', full && 'work-steps-full')
    .attrs({
      'aria-label': 'Steps',
      start: String(firstStep + 1),
      tabindex: full ? '0' : undefined,
    })

  const rows = full && active && work.open ? list.onMount(FollowWorkSteps()) : list

  return HistoryWindow(h, {
    key: 'steps',
    props: { kind: 'Steps', count: steps.length, firstStep, candidates: thoughtIndices(steps) },
    view: ({ list: windowed, indices }) =>
      windowed(h.div).children(
        rows.children(
          indices.map((index) => {
            const step = steps[index]

            return step !== undefined && stepRow(h, step, props)
          }),
        ),
      ),
  })
}

const rangeButton = (h: H, full: boolean, count: number) =>
  h.button
    .class('work-range')
    .attrs({
      type: 'button',
      'aria-controls': h.id('work-steps'),
      'aria-expanded': `${full}`,
    })
    .on('click', WorkBlockMessage.ChoseView({ view: full ? 'Recent' : 'Full' }))
    .onMount(ReturnFocus({ container: '.work', target: '.work-summary' }))
    .children(full ? `Show latest ${recentStepCount} steps` : `Show all ${count} steps`)

export const KeepWorkFocus = Mount.make('KeepWorkFocus', {}, (summary: HTMLButtonElement) =>
  Effect.addFinalizer(() =>
    Effect.sync(() => {
      const block = summary.closest<HTMLElement>('.work')

      if (block?.contains(summary.ownerDocument.activeElement)) {
        block.focus({ preventScroll: true })
      }
    }),
  ).pipe(Effect.as(Component.noop)),
)

const viewedImages = (h: H, { thread, work }: typeof WorkBlockProps.Type) =>
  work.images !== undefined &&
  SentImages(h, {
    key: `viewed-${thread}-${work.sequence}`,
    props: { thread, attachments: work.images, compact: true },
  })

const workHead = <R>(
  h: H,
  props: typeof WorkBlockProps.Type,
  summary: View.Input<typeof WorkBlockMessage.Type, R>,
) => h.div.key('head').class('work-head').children(summary, viewedImages(h, props))

const summaryButton = (h: H, { work, active }: typeof WorkBlockProps.Type, expanded: boolean) =>
  h.button
    .key('summary')
    .class('work-summary')
    .onMount(KeepWorkFocus())
    .attrs({
      type: 'button',
      'aria-controls': h.id('work-panel'),
      'aria-expanded': `${expanded}`,
    })
    .on('click', WorkBlockMessage.ChoseView({ view: expanded ? 'Summary' : 'Full' }))
    .children(
      h.span.class('work-disclosure').children(icon(h, expanded ? 'chevronDown' : 'chevronRight')),
      h.span.class('work-title').children(workTitle(work, active)),
      duration(h, work),
    )

const blockView = (live: boolean, display: WorkDisplay, override?: typeof BlockView.Type) => {
  if (!live) {
    return override === 'Full' ? 'Full' : 'Summary'
  }

  return override ?? (display === 'Zen' ? 'Summary' : display)
}

const workPanel = (
  h: H,
  props: typeof WorkBlockProps.Type,
  live: boolean,
  view: typeof BlockView.Type,
) => {
  const expanded = view !== 'Summary'
  const full = view === 'Full'
  const count = props.work.steps.length

  return h.div
    .class('work')
    .attrs({
      tabindex: '-1',
      'data-entry': String(props.work.sequence),
    })
    .children(
      workHead(h, props, summaryButton(h, props, expanded)),
      h.div
        .id(h.id('work-panel'))
        .attr('hidden', expanded ? undefined : '')
        .children(
          expanded && live && count > recentStepCount && rangeButton(h, full, count),
          expanded && stepsView(h, props, full),
        ),
    )
}

export const WorkBlock = Html.component({
  name: 'WorkBlock',
  props: WorkBlockProps,
  model: Schema.Struct({
    override: Schema.NullOr(ViewChoice),
  }),
  message: WorkBlockMessage,
  reads: { choices: { provider: WorkViews, optional: true } },
}).make({
  init: () => ({ override: null }),
  update: {
    ChoseView: ($, { view }) => {
      const choice = { display: $.props.display, view }

      return $.reads.choices === undefined
        ? $.evolve({ override: choice })
        : $.send(
            WorkViews,
            WorkViewsMessage.ChoseBlockView({ sequence: $.props.work.sequence, choice }),
          )
    },
  },
  view: (h, model) => {
    const { work, active, display } = h.props
    const only = standaloneTool(work)

    if (only !== undefined) {
      return h.div
        .class('work')
        .attrs({ tabindex: '-1', 'data-entry': String(work.sequence) })
        .children(
          workHead(
            h,
            h.props,
            h.ol
              .key('step')
              .class('work-steps work-single')
              .attr('aria-label', 'Steps')
              .children(toolRow(h, only, h.props)),
          ),
        )
    }

    if (work.steps.length === 0) {
      return h.div
        .class('work')
        .attrs({ tabindex: '-1', 'data-entry': String(work.sequence) })
        .children(
          workHead(
            h,
            h.props,
            h.span.key('title').class('work-title').children(workTitle(work, active)),
          ),
        )
    }

    const live = work.open && active
    const override = h.reads.choices?.[work.sequence] ?? model.override
    const view = blockView(live, display, override?.display === display ? override.view : undefined)

    return workPanel(h, h.props, live, view)
  },
})
