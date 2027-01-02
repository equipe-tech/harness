import type { TimelineEntry } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { limitPause } from '../quota-pause.ts'
import { runStopText } from '../run-stop.ts'
import { messageTime } from './MessageTime.ts'

export type StopRetry<M> = {
  readonly stop: number
  readonly blocked: boolean
  readonly sending: boolean
  readonly send: () => M
}

type RunStopped = Extract<TimelineEntry, { _tag: 'RunStopped' }>

const retryButton = <M>(h: Html.H<M>, retry: StopRetry<M>, label: string) =>
  h.button
    .class(buttonClass({ variant: 'ghost', size: 'xs' }), 'run-stop-retry')
    .attrs({ type: 'button', 'aria-busy': `${retry.sending}` })
    .disabled(retry.blocked)
    .on('click', () => retry.send())
    .children(icon(h, 'retry'), label)

const stoppedText = <M>(h: Html.H<M>, entry: RunStopped) => {
  const pause = limitPause(entry)

  return pause
    ? [
        'Paused at ',
        messageTime(h, pause.at),
        pause.teamLimit === undefined
          ? ' · Usage limit reached'
          : ` · Team limit of ${pause.teamLimit}% reached`,
      ]
    : runStopText(entry)
}

export const runStopView = <M>(h: Html.H<M>, entry: RunStopped, retry: StopRetry<M> | undefined) =>
  h.div
    .key(String(entry.sequence))
    .class('run-stop')
    .attrs({ 'data-cause': entry.cause, 'data-reason': entry.reason })
    .children(
      h.span.class('run-stop-text').children(stoppedText(h, entry)),
      retry?.stop === entry.sequence &&
        retryButton(h, retry, entry.cause === 'Cancelled' ? 'Continue' : 'Retry'),
    )

export const unrecordedStopView = <M>(
  h: Html.H<M>,
  text: string,
  retry: StopRetry<M> | undefined,
) =>
  h.div
    .key('unrecorded-stop')
    .class('run-stop')
    .attrs({ 'data-cause': 'Failed' })
    .children(
      h.span.class('run-stop-text').children(text),
      retry !== undefined && retryButton(h, retry, 'Retry'),
    )
