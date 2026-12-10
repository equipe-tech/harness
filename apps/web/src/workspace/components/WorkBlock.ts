import type { ThreadId } from '@harness/contracts/ids'
import type { TimelineEntry, WorkStep } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'
import { threadStatus } from '#components/ThreadStatus'

import { retryText, toolLabel, workTitle } from '../work-summary.ts'
import { Thought } from './Thought.ts'

type Work = Extract<TimelineEntry, { _tag: 'Work' }>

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

export const workBlock = <M>(
  h: Html.H<M>,
  thread: ThreadId,
  work: Work,
  active: boolean,
  worker: boolean,
) =>
  h.details
    .key(`work-${work.sequence}`)
    .class('work')
    .attr('open', work.open && active ? '' : undefined)
    .children(
      h.summary
        .class('work-summary')
        .children(h.span.class('work-title').children(workTitle(work, active))),
      h.ol
        .class('work-steps')
        .attr('aria-label', 'Steps')
        .children(work.steps.map((step) => stepRow(h, thread, step, active, worker))),
    )
