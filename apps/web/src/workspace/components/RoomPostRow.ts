import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import type { RoomRow } from '../room-log-rows.ts'

export const roomPostRow = <M>(
  _h: Html.H<M>,
  _row: RoomRow,
  _threads: ReadonlyArray<ThreadSummary>,
  _members: ReadonlyArray<ThreadSummary>,
  _actions: {
    readonly picked: (thread: ThreadSummary['id']) => M
    readonly resend: M | undefined
    readonly resending: boolean
  },
): View.Input<M> => undefined
