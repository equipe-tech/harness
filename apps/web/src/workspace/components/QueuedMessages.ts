import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { ChangeQueuedMessage } from '@harness/contracts/message-queue'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { describedHint, namedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'

import { queueMoves } from '../queued-messages.ts'
import type { QueuedMessage } from '../queued-messages.ts'
import { singleClick } from '../repeated-click.ts'
import { SentImages } from './SentImages.ts'
import { userText } from './UserMessage.ts'

const visibleRows = 3

export type QueueActions<M> = {
  readonly changed: (item: InputId, change: ChangeQueuedMessage['change']) => () => M
  readonly edited: (item: InputId) => M
  readonly cancelled: M
  readonly toggled: M
}

type Queue<M> = {
  readonly thread: ThreadId
  readonly messages: ReadonlyArray<QueuedMessage>
  readonly workers: ReadonlyArray<ThreadSummary>
  readonly pending: string | undefined
  readonly held: boolean
  readonly live: boolean
  readonly busy: boolean
  readonly saving: boolean
  readonly editing: InputId | undefined
  readonly editBlock: string | undefined
  readonly sends: string | undefined
  readonly expanded: boolean
  readonly actions: QueueActions<M>
}

const iconButton = <M>(
  h: Html.H<M>,
  name: IconName,
  label: string,
  disabled: boolean,
  clicked: M | (() => M),
) =>
  h.button
    .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
    .attrs({ type: 'button', ...namedHint(label), ...singleClick })
    .disabled(disabled)
    .on('click', clicked)
    .children(icon(h, name))

const editingActions = <M>(h: Html.H<M>, { saving, actions }: Queue<M>) => [
  h.span.class('queued-message-state').children('Editing in the composer'),
  h.button
    .class(buttonClass({ variant: 'ghost', size: 'xs' }))
    .attrs({ type: 'button', 'aria-label': 'Cancel editing queued message' })
    .disabled(saving)
    .on('click', actions.cancelled)
    .children('Cancel'),
]

const moveButtons = <M>(h: Html.H<M>, queue: Queue<M>, item: InputId, index: number) => {
  const { up, down } = queueMoves(queue.messages, index)
  const { changed } = queue.actions

  return [
    iconButton(
      h,
      'chevronUp',
      'Move up',
      queue.busy || up === undefined,
      changed(item, { _tag: 'Move', before: up ?? null }),
    ),
    iconButton(
      h,
      'chevronDown',
      'Move down',
      queue.busy || down === undefined,
      changed(item, { _tag: 'Move', before: down ?? null }),
    ),
  ]
}

const rowActions = <M>(h: Html.H<M>, queue: Queue<M>, item: InputId, index: number) => {
  const { actions, busy, editBlock, messages, sends } = queue

  return [
    ...(messages.length > 1 ? moveButtons(h, queue, item, index) : []),
    sends !== undefined &&
      h.button
        .class(buttonClass({ variant: 'ghost', size: 'xs' }))
        .attrs({ type: 'button', ...describedHint(sends), ...singleClick })
        .disabled(busy)
        .on('click', actions.changed(item, { _tag: 'Send' }))
        .children(icon(h, 'send'), 'Send now'),
    h.span
      .attr('data-hint', editBlock)
      .children(
        iconButton(
          h,
          'pen',
          'Edit queued message',
          busy || editBlock !== undefined,
          actions.edited(item),
        ),
      ),
    iconButton(
      h,
      'close',
      'Remove queued message',
      busy,
      actions.changed(item, { _tag: 'Remove' }),
    ),
  ]
}

const queuedRow = <M>(
  h: Html.H<M>,
  queue: Queue<M>,
  message: QueuedMessage,
  index: number,
  total: number,
) => {
  const { item } = message.queue
  const { attachments = [] } = message
  const editing = item === queue.editing

  return h.li
    .key(item)
    .class('queued-message')
    .attrs({
      'aria-label': `Queued message ${index + 1} of ${total}, not sent`,
      'aria-current': editing ? 'true' : undefined,
    })
    .children(
      h.div.class('queued-message-body').children(
        attachments.length > 0 &&
          SentImages(h, {
            key: `queued-images-${item}`,
            props: { thread: queue.thread, attachments },
          }),
        message.text.trim() !== '' &&
          h.p
            .class('queued-message-text')
            .children(...userText(h, queue.thread, queue.workers, message, undefined)),
      ),
      queue.live &&
        h.div
          .class('queued-message-actions')
          .children(...(editing ? editingActions(h, queue) : rowActions(h, queue, item, index))),
    )
}

const pendingRow = <M>(h: Html.H<M>, text: string) =>
  h.li
    .key('pending')
    .class('queued-message')
    .attr('aria-busy', 'true')
    .children(
      h.div.class('queued-message-body').children(h.p.class('queued-message-text').children(text)),
      h.span.class('queued-message-state').children('Saving'),
    )

export const queuedMessageList = <M>(h: Html.H<M>, queue: Queue<M>) => {
  const { messages, pending, held, expanded } = queue
  const total = messages.length + (pending === undefined ? 0 : 1)

  if (total === 0) {
    return undefined
  }

  const folds = total > visibleRows
  const shown = folds && !expanded ? messages.slice(0, visibleRows - 1) : messages
  const count = `${total} queued${held ? ', on hold' : ''}`
  const list = `queue-${queue.thread}`

  return h.section
    .key('queued-messages')
    .class('queued-messages')
    .attr('aria-label', 'Queued messages')
    .children(
      h.div.class('queued-messages-heading').children(
        h.span.attr('aria-live', 'polite').children(count),
        folds &&
          h.button
            .class(buttonClass({ variant: 'link', size: 'xs' }))
            .attrs({ type: 'button', 'aria-expanded': `${expanded}`, 'aria-controls': list })
            .on('click', queue.actions.toggled)
            .children(expanded ? 'Show fewer' : `Show all ${total}`),
      ),
      h.ol
        .id(list)
        .class('queued-messages-list')
        .children(
          ...shown.map((message, index) => queuedRow(h, queue, message, index, total)),
          pending !== undefined && pendingRow(h, pending),
        ),
    )
}
