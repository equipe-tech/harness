import type { GroupThreads } from '@harness/contracts/coordination'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'

import type { AppModel } from '../app-state.ts'
import { currentGroup } from './sidebar-groups.ts'
import { startedThreadChange } from './thread-changes.ts'

type Changes = AppModel['threadChanges']

const destination = (
  { action, project, group }: typeof GroupThreads.Type,
  threads: ReadonlyArray<ThreadSummary>,
) => {
  if (action === 'remove') {
    return null
  }

  return action === 'add' && group !== undefined ? currentGroup(threads, project, group) : undefined
}

export const startedGroupMove = (
  model: Pick<AppModel, 'threadChanges' | 'threadChangeSequence'>,
  operation: number,
  request: typeof GroupThreads.Type,
  threads: ReadonlyArray<ThreadSummary>,
) => {
  const { threadChanges, threadChangeSequence } = model
  const group = destination(request, threads)

  if (group === undefined) {
    return { threadChanges, threadChangeSequence }
  }

  return (request.expectedMemberships ?? [])
    .filter((member) => member.group !== (group?.id ?? null))
    .reduce(
      (state, { thread, group: previous }) =>
        startedThreadChange(state, thread, { _tag: 'Group', operation, previous, group }),
      { threadChanges, threadChangeSequence },
    )
}

export const settledGroupMove = (changes: Changes, operation: number, accepted: boolean): Changes =>
  changes.flatMap((change) => {
    if (change.edit._tag !== 'Group' || change.edit.operation !== operation) {
      return [change]
    }

    return accepted && change.overlay ? [{ ...change, sending: false }] : []
  })

export const showsGroupSaving = (
  { groupPending, groupEditor, groupSequence, threadChanges }: AppModel,
  threads: ReadonlyArray<ThreadSummary>,
) => {
  if (!groupPending || groupEditor !== null) {
    return groupPending
  }

  const moves = threadChanges.flatMap(({ id, edit }) =>
    edit._tag === 'Group' && edit.operation === groupSequence
      ? [{ id, group: edit.group?.id }]
      : [],
  )

  return (
    moves.length === 0 ||
    moves.some(({ id, group }) => threads.find((row) => row.id === id)?.group?.id !== group)
  )
}
