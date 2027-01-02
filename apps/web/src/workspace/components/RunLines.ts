import type { ThreadDetail, TimelineEntry } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

import { commandOutcome } from '../background-commands.ts'
import { limitPause } from '../quota-pause.ts'
import { continuationText } from '../turns.ts'
import { messageTime } from './MessageTime.ts'
import { ModelContinued } from './ModelContinued.ts'

export const runContinueView = <M>(
  h: Html.H<M>,
  entry: Extract<TimelineEntry, { _tag: 'RunContinued' }>,
  timeline: ThreadDetail['timeline'],
) => {
  const { at, model, sequence } = entry
  const previous = timeline[timeline.findIndex((candidate) => candidate.sequence === sequence) - 1]
  const line = h.p.key(String(sequence)).class('run-continue')

  if (at === undefined || !limitPause(previous)) {
    return line.children(continuationText(entry))
  }

  return line.children(
    model === undefined
      ? ['Resumed at ', messageTime(h, at)]
      : ModelContinued(h, { key: `continued-${sequence}`, props: { model, at } }),
  )
}

export const backgroundMessage = <M>(
  h: Html.H<M>,
  entry: Extract<TimelineEntry, { _tag: 'BackgroundFinished' }>,
) =>
  h.p
    .key(String(entry.sequence))
    .class('background-finished')
    .attrs({
      role: 'note',
      'aria-label': 'Background command',
      'data-failed': entry.status === 'error' ? '' : undefined,
    })
    .children(icon(h, 'terminal'), `${entry.name} · ${commandOutcome(entry)}`)
