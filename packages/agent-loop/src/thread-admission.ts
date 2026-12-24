import type { InputId, ThreadId } from '@harness/contracts/ids'
import { Context, Effect } from 'effect'

import type { ThreadAdmissionRows } from './database-protocol.ts'
import { readHistoryRows } from './saved-thread-history.ts'
import type { SavedRow } from './saved-thread-history.ts'
import type { JournalCoverage } from './workspace-change-journal.ts'

export type AdmissionQuestions = {
  readonly inputId?: InputId | undefined
  readonly after?: number | undefined
  readonly titles?: boolean | undefined
  readonly quota?: boolean | undefined
}

export const AdmittedSchema = Context.Reference<JournalCoverage | undefined>(
  'harness/AdmittedSchema',
  { defaultValue: () => undefined },
)

type TakeTail = (threadId: ThreadId, after: number) => ReadonlyArray<SavedRow> | undefined

export const AdmittedTail = Context.Reference<TakeTail>('harness/AdmittedTail', {
  defaultValue: () => () => undefined,
})

type HeldTail = { readonly take: TakeTail; readonly discard: () => void }

export const withoutTail: HeldTail = {
  take: () => undefined,
  discard: () => undefined,
}

const holdTail = (
  threadId: ThreadId,
  after: number | undefined,
  rows: ReadonlyArray<SavedRow> | undefined,
): HeldTail => {
  let held = rows

  const discard = () => {
    held = undefined
  }

  const take: TakeTail = (id, cursor) => {
    const tail = id === threadId && cursor === after ? held : undefined

    discard()

    return tail
  }

  return { take, discard }
}

export const admittedThread = (
  threadId: ThreadId,
  { after }: AdmissionQuestions,
  { thread, receipt, tail, untitledFrom, scheduled }: ThreadAdmissionRows,
  coverage: JournalCoverage,
) => ({
  thread,
  untitledFrom,
  scheduled,
  coverage,
  receipt: Effect.map(readHistoryRows(receipt, 0), ({ events }) => events),
  tail: holdTail(threadId, after, tail),
})
