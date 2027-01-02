import type { TimelineEntry } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { workMark } from '#components/WorkMark'

import { compactionText } from '../thread-compaction.ts'

export const compactionRow = <M>(
  h: Html.H<M>,
  entry: Extract<TimelineEntry, { _tag: 'Compaction' }>,
) =>
  h.p
    .key(String(entry.sequence))
    .class('context-compaction')
    .attr('data-status', entry.status)
    .children(workMark(h, 'Compaction'), compactionText(entry))

export const compactingRow = <M>(h: Html.H<M>) =>
  h.p
    .key('compacting')
    .class('context-compaction')
    .attr('role', 'status')
    .children(workMark(h, 'Compaction', true), 'Compacting context')
