import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Subscription } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { liveWorkspace, selectedId } from './app-queries.ts'
import { AppMessage } from './app-state.ts'
import { startedRename } from './workspace/inline-rename.ts'
import {
  deletedThreadChanges,
  deletingThread,
  pendingThreadChanges,
  sameThreadField,
  supersedesMove,
  withoutThreadChange,
} from './workspace/thread-changes.ts'
import type { ThreadChange } from './workspace/thread-changes.ts'

const retiredOverlay = (change: ThreadChange): ReadonlyArray<ThreadChange> =>
  change.sending && change.edit._tag !== 'Delete' ? [{ ...change, overlay: false }] : []

const expiredThreadChange = AppDef.update('ExpiredThreadChange', ($, { sequence, sending }) => {
  const changes = $.model.threadChanges

  const expired = changes.find(
    (change) => change.sequence === sequence && change.sending === sending,
  )

  if (!expired || expired.edit._tag === 'Delete') {
    return $.model
  }

  return $.evolve({
    threadChanges: changes.flatMap((change) =>
      (change.sequence <= sequence && sameThreadField(change, expired)) ||
      supersedesMove(expired, change)
        ? retiredOverlay(change)
        : [change],
    ),
  })
})

type Scope = Pick<Parameters<typeof expiredThreadChange>[0], 'model' | 'props' | 'queries'>

const pending = ({ model, props, queries }: Scope) => {
  const { workspace, thread } = queries

  if (!AsyncResult.isSuccess(workspace)) {
    return model.threadChanges
  }

  const selected = selectedId(workspace, model, props.selected) ?? null

  return pendingThreadChanges(model.threadChanges, liveWorkspace(workspace.value, thread, selected))
}

const releaseUnread = ({ heldUnread }: Scope['model'], id: ThreadId, sequence?: number) =>
  heldUnread?.id === id && (sequence === undefined || sequence === heldUnread.change)
    ? { heldUnread: null }
    : {}

export const clearedThreadChanges = (scope: Scope, id: ThreadId) => {
  const { model } = scope

  return {
    threadChanges: deletedThreadChanges(model.threadChanges, id),
    ...releaseUnread(model, id),
    ...(model.threadMenu?.id === id && { threadMenu: null }),
    ...(model.threadRename?.target === id && { threadRename: null }),
    ...(model.threadActionFailure?.id === id && { threadActionFailure: null }),
    ...(model.created === id && { created: null }),
    ...(model.previousThread === id && { previousThread: null }),
    ...(model.hoveredThread === id && { hoveredThread: null }),
  }
}

const expiration = ({ sequence, sending }: ThreadChange) =>
  Subscription.make(
    `thread-change-${sequence}-${sending ? 'sending' : 'sent'}`,
    Stream.fromEffect(
      Effect.as(
        Effect.sleep(sending ? '30 seconds' : '5 seconds'),
        AppMessage.ExpiredThreadChange({ sequence, sending }),
      ),
    ),
  )

export const threadChangeSubscriptions = (scope: Scope) => {
  const changes = scope.model.threadChanges

  if (changes.length === 0) {
    return []
  }

  const outstanding = pending(scope)

  return changes.map(
    (change) =>
      change.overlay &&
      (outstanding.includes(change)
        ? change.edit._tag !== 'Delete' && expiration(change)
        : Subscription.make(
            `reflected-thread-change-${change.sequence}`,
            Stream.make(AppMessage.ReflectedThreadChange({ sequence: change.sequence })),
          )),
  )
}

type OtherEdit = Extract<ThreadChange['edit'], { _tag: 'Delete' | 'Group' | 'Place' }>

const settlesElsewhere = (edit: ThreadChange['edit']): edit is OtherEdit =>
  edit._tag === 'Delete' || edit._tag === 'Group' || edit._tag === 'Place'

const settledThreadChange = AppDef.update('SettledThreadChange', ($, { sequence, error }) => {
  const changes = $.model.threadChanges
  const change = changes.find((entry) => entry.sequence === sequence && entry.sending)

  if (!change) {
    return $.model
  }

  if (error === null) {
    const visible = change.overlay && pending($).includes(change)

    return $.evolve({
      threadChanges: changes.flatMap((entry) =>
        entry !== change ? [entry] : visible ? [{ ...entry, sending: false }] : [],
      ),
    })
  }

  const { edit, id } = change
  const threadChanges = withoutThreadChange(changes, change)

  if (
    settlesElsewhere(edit) ||
    deletingThread(changes, id) ||
    threadChanges.some((entry) => entry.sequence > sequence && sameThreadField(entry, change))
  ) {
    return $.evolve({ threadChanges })
  }

  if (edit._tag === 'Rename' && $.model.threadRename === null) {
    return $.evolve({
      threadChanges,
      threadRename: { ...startedRename(id, edit.previous), draft: edit.title, error },
    })
  }

  return $.evolve({
    threadChanges,
    ...releaseUnread($.model, id, sequence),
    threadActionFailure: { id, action: edit._tag, reason: error },
  })
})

export const threadChangeUpdates = {
  SettledThreadChange: settledThreadChange,
  ExpiredThreadChange: expiredThreadChange,
  ReflectedThreadChange: AppDef.update('ReflectedThreadChange', ($, { sequence }) => {
    const changes = $.model.threadChanges
    const reflected = changes.find((change) => change.sequence === sequence)

    return reflected === undefined
      ? $.model
      : $.evolve({
          threadChanges: changes.flatMap((change) =>
            change === reflected || supersedesMove(reflected, change)
              ? retiredOverlay(change)
              : [change],
          ),
        })
  }),
}
