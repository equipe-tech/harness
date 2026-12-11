import { ThreadId } from '@harness/contracts/ids'
import { ThreadDetail } from '@harness/contracts/workspace-rpc'
import type { WorkStep } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'
import { threadStatus } from '#components/ThreadStatus'

import { WorkDisplay } from '../../settings/preferences.ts'
import { FollowWorkSteps } from '../work-step-scroll.ts'
import { retryText, toolLabel, workTitle } from '../work-summary.ts'
import { Thought } from './Thought.ts'

const Work = ThreadDetail.fields.timeline.value.cases.Work

type Tool = Extract<WorkStep, { _tag: 'Tool' }>

const toolIcons: Record<Tool['kind'], IconName> = {
  Command: 'terminal',
  CommandSession: 'terminal',
  Read: 'file',
  Edit: 'pen',
  Search: 'search',
  Files: 'folder',
  Recall: 'history',
  Script: 'script',
  Question: 'question',
  Task: 'delegate',
  WorkerMessage: 'delegate',
  Other: 'tool',
}

const prose = new Set<Tool['kind']>(['Question', 'Task', 'WorkerMessage'])

const glyph = <M>(h: Html.H<M>, kind: Tool['kind'], status: Tool['status']) => {
  switch (status) {
    case 'Running':
    case 'Waiting':
      return threadStatus(h, status)
    default:
      return icon(h, toolIcons[kind])
  }
}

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

const toolRow = <M>(h: Html.H<M>, step: Tool, active: boolean, worker: boolean) => {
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
    )
}

const noteRow = <M>(h: Html.H<M>, sequence: number, name: IconName, text: string, target = '') =>
  h.li
    .key(String(sequence))
    .class('step')
    .children(h.span.class('step-glyph').children(icon(h, name)), stepLabel(h, text, target))

const stepRow = <M>(
  h: Html.H<M>,
  thread: ThreadId,
  step: WorkStep,
  active: boolean,
  worker: boolean,
) => {
  switch (step._tag) {
    case 'Tool':
      return toolRow(h, step, active, worker)
    case 'WorkerQuestion':
      return h.li
        .key(String(step.sequence))
        .class('step')
        .children(
          h.span.class('step-glyph').children(icon(h, 'question')),
          stepLabel(h, 'A worker asked', step.text, true),
        )
    case 'Thought':
      return Thought(h, {
        key: `thought-${thread}-${step.sequence}`,
        props: { text: step.text },
      })
    case 'Retry':
      return noteRow(h, step.sequence, 'retry', retryText(step))
    case 'Compaction':
      return noteRow(h, step.sequence, 'compact', 'Compacted the history')
    case 'Instructions':
      return noteRow(h, step.sequence, 'file', 'Loaded instructions', step.paths.join(', '))
  }
}

const recentStepCount = 6

const BlockView = WorkDisplay.pick(['Summary', 'Recent', 'Full'])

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

const stepsView = (
  h: H,
  { thread, work, active, worker }: typeof WorkBlockProps.Type,
  full: boolean,
) => {
  const steps = full ? work.steps : work.steps.slice(-recentStepCount)
  const scroll = full && steps.length > recentStepCount

  const list = h.ol
    .key('steps')
    .id(h.id('work-steps'))
    .class('work-steps', scroll && 'work-steps-full')
    .attrs({
      'aria-label': 'Steps',
      start: String(work.steps.length - steps.length + 1),
      tabindex: scroll ? '0' : undefined,
    })
    .children(steps.map((step) => stepRow(h, thread, step, active, worker)))

  return scroll && active && work.open ? list.onMount(FollowWorkSteps()) : list
}

const rangeButton = (h: H, full: boolean, count: number) =>
  h.button
    .class('work-range')
    .attrs({ type: 'button', 'aria-controls': h.id('work-steps'), 'aria-expanded': `${full}` })
    .on('click', WorkBlockMessage.ChoseView({ view: full ? 'Recent' : 'Full' }))
    .children(full ? `Show latest ${recentStepCount} steps` : `Show all ${count} steps`)

const summaryButton = (h: H, title: string, expanded: boolean) =>
  h.button
    .class('work-summary')
    .attrs({
      type: 'button',
      'aria-controls': h.id('work-panel'),
      'aria-expanded': `${expanded}`,
    })
    .on('click', WorkBlockMessage.ChoseView({ view: expanded ? 'Summary' : 'Full' }))
    .children(
      h.span.class('work-disclosure').children(icon(h, expanded ? 'chevronDown' : 'chevronRight')),
      h.span.class('work-title').children(title),
    )

const blockView = (live: boolean, display: WorkDisplay, override?: typeof BlockView.Type) => {
  if (!live) {
    return override === 'Full' ? 'Full' : 'Summary'
  }

  return override ?? (display === 'Zen' ? 'Summary' : display)
}

export const WorkBlock = Html.component({
  name: 'WorkBlock',
  props: WorkBlockProps,
  model: Schema.Struct({
    override: Schema.NullOr(Schema.Struct({ display: WorkDisplay, view: BlockView })),
  }),
  message: WorkBlockMessage,
}).make({
  init: () => ({ override: null }),
  update: {
    ChoseView: ($, { view }) => $.evolve({ override: { display: $.props.display, view } }),
  },
  view: (h, { override }) => {
    const { work, active, display } = h.props
    const live = work.open && active
    const view = blockView(live, display, override?.display === display ? override.view : undefined)
    const expanded = view !== 'Summary'
    const full = view === 'Full'

    return h.div
      .class('work')
      .attrs({ 'data-view': view.toLowerCase(), 'data-live': live ? '' : undefined })
      .children(
        summaryButton(h, workTitle(work, active), expanded),
        h.div
          .id(h.id('work-panel'))
          .attr('hidden', expanded ? undefined : '')
          .children(
            expanded &&
              live &&
              work.steps.length > recentStepCount &&
              rangeButton(h, full, work.steps.length),
            expanded && stepsView(h, h.props, full),
          ),
      )
  },
})
