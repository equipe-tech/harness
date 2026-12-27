import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import { threadStatus } from '#components/ThreadStatus'

import { draggedReference } from '../reference-drag.ts'
import type { DraggedReference } from '../reference-drag.ts'

type Row<M> = {
  readonly status: ThreadSummary['status']
  readonly title: string
  readonly time: string | undefined
  readonly current: boolean
  readonly open: M
  readonly label?: string
  readonly description?: string
  readonly hint?: string | undefined
  readonly identity?: View.Input<M> | undefined
  readonly drag?: DraggedReference | undefined
}

export const activityRow = <M>(h: Html.H<M>, row: Row<M>) =>
  h.button
    .class('worker-row')
    .attrs({
      type: 'button',
      ...(row.drag && draggedReference(row.drag)),
      title: row.hint ?? row.description ?? row.title,
      'data-status': row.status,
      'aria-current': row.current ? 'true' : undefined,
      'aria-label': row.label,
      'aria-description': row.description,
    })
    .on('click', row.open)
    .children(
      threadStatus(h, row.status),
      h.span.class('thread-title').children(row.title),
      row.time !== undefined && h.span.class('worker-age').children(row.time),
      row.identity,
    )

export const trayHeading = <M>(
  h: Html.H<M>,
  title: string,
  hide: { label: string; action: M } | undefined,
) =>
  h.div.class('worker-group').children(
    h.h2.children(title),
    hide &&
      h.button
        .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
        .attrs({ type: 'button', 'aria-label': hide.label })
        .on('click', hide.action)
        .children(icon(h, 'chevronDown')),
  )

export const overviewHeading = <M>(h: Html.H<M>, title: string, count: number) =>
  h.h2
    .class('worker-overview-heading')
    .children(title, h.span.class('worker-age').children(String(count)))

export const finishedToggle = <M>(h: Html.H<M>, folded: number, expanded: boolean, toggled: M) =>
  folded > 0 &&
  h.button
    .class('worker-more')
    .attrs({ type: 'button', 'aria-expanded': `${expanded}` })
    .on('click', toggled)
    .children(icon(h, 'chevronRight'), expanded ? 'Show less' : `Show ${folded} more`)
