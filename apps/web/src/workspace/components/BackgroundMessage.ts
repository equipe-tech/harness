import type { TimelineEntry } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

import { commandOutcome } from '../background-commands.ts'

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
