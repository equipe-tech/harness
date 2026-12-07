import type { TimelineEntry, WorkStep } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'

import { retryText, toolLabel, workTitle } from '../work-summary.ts'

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

const thoughtFold = 280

const prose = new Set<Tool['kind']>(['Question', 'Task', 'WorkerMessage'])

const thought = <M>(h: Html.H<M>, text: string) =>
  text.length <= thoughtFold
    ? h.p.class('thought-text').children(text)
    : h.details
        .class('thought')
        .children(
          h.summary.children(
            h.span.class('thought-preview').children(`${text.slice(0, thoughtFold).trimEnd()}…`),
            h.span.class('thought-more').children('Show all'),
            h.span.class('thought-less').children('Show less'),
          ),
          h.p.class('thought-text').children(text),
        )

const changeCounts = <M>(h: Html.H<M>, { added, removed }: NonNullable<Tool['changes']>) =>
  h.span.class('step-changes').children(`+${added}`, removed > 0 && ` −${removed}`)

const toolRow = <M>(h: Html.H<M>, step: Tool, active: boolean, worker: boolean) => {
  const { verb, target, status, note } = toolLabel(step, active, worker)

  return h.li
    .key(String(step.sequence))
    .class('step')
    .attr('data-status', status)
    .children(
      icon(h, toolIcons[step.kind]),
      h.span.class('step-label').children(
        h.span.class('step-verb').children(verb),
        target !== '' &&
          h.span
            .class('step-target', prose.has(step.kind) && 'step-prose')
            .attr('title', target)
            .children(target),
      ),
      status === 'Completed' && step.changes && changeCounts(h, step.changes),
      note !== undefined && h.span.class('step-note').children(note),
    )
}

const noteRow = <M>(h: Html.H<M>, sequence: number, name: IconName, text: string) =>
  h.li
    .key(String(sequence))
    .class('step')
    .children(icon(h, name), h.span.class('step-label').children(text))

const stepRow = <M>(h: Html.H<M>, step: WorkStep, active: boolean, worker: boolean) => {
  switch (step._tag) {
    case 'Tool':
      return toolRow(h, step, active, worker)
    case 'WorkerQuestion':
      return h.li
        .key(String(step.sequence))
        .class('step')
        .children(
          icon(h, 'question'),
          h.span
            .class('step-label')
            .children(
              h.span.class('step-verb').children('A worker asked'),
              h.span.class('step-target step-prose').attr('title', step.text).children(step.text),
            ),
        )
    case 'Thought':
      return h.li
        .key(String(step.sequence))
        .class('step step-thought')
        .children(icon(h, 'thought'), thought(h, step.text))
    case 'Retry':
      return noteRow(h, step.sequence, 'retry', retryText(step))
    case 'Compaction':
      return noteRow(h, step.sequence, 'compact', 'Compacted the history')
  }
}

export const workBlock = <M>(h: Html.H<M>, work: Work, active: boolean, worker: boolean) =>
  h.details
    .key(`work-${work.sequence}`)
    .class('work')
    .attr('open', work.open && active ? '' : undefined)
    .children(
      h.summary
        .class('work-summary')
        .children(
          h.span.class('work-title').children(workTitle(work, active)),
          icon(h, 'chevronDown'),
        ),
      h.ol
        .class('work-steps')
        .attr('aria-label', 'Steps')
        .children(work.steps.map((step) => stepRow(h, step, active, worker))),
    )
