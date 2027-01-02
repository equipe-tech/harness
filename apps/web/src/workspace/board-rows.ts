import type { BoardTaskId } from '@harness/contracts/board'
import type { BoardTaskRow, FinishedTasks } from '@harness/contracts/board-view'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { Function } from 'effect'

import type { BoardChoice } from './room-panel.ts'

export const taskRowKey = (id: BoardTaskId) => `board:${id}`

export const taskStates: Record<BoardTaskRow['state']['_tag'], string> = {
  Open: 'Not started',
  Claimed: 'In progress',
  Suspended: 'In progress',
  Blocked: 'Blocked',
  Completed: 'Finished',
  Cancelled: 'Cancelled',
}

const openLabels = [
  'Stopped',
  'Blocked',
  'In progress',
  'Stopped by you',
  'Ready',
  'Waiting for other tasks',
] as const

export type OpenLabel = (typeof openLabels)[number]

const openLabel = ({ state, stopped, ready }: BoardTaskRow): OpenLabel => {
  if (stopped) {
    return stopped === 'ByUser' ? 'Stopped by you' : 'Stopped'
  }

  if (state._tag === 'Blocked') {
    return 'Blocked'
  }

  if ('member' in state) {
    return 'In progress'
  }

  return ready ? 'Ready' : 'Waiting for other tasks'
}

export const openSections = (tasks: ReadonlyArray<BoardTaskRow>) => {
  const sections = Map.groupBy(tasks, openLabel)

  return openLabels.flatMap((label) => {
    const rows = sections.get(label)

    return rows ? [{ label, rows }] : []
  })
}

export const finishedList = (
  live: FinishedTasks,
  older: BoardChoice['older'],
): NonNullable<BoardChoice['older']> => {
  const held = new Set(older?.tasks.map(({ id }) => id))
  const last = live.tasks.at(-1)

  return older && last && held.has(last.id)
    ? { ...older, tasks: [...live.tasks.filter(({ id }) => !held.has(id)), ...older.tasks] }
    : live
}

const titles = (threads: ReadonlyArray<ThreadSummary>): ReadonlyMap<ThreadId, string> =>
  new Map(threads.map(({ id, title }) => [id, title]))

export const boardPeople = Function.memoize((members: ReadonlyArray<ThreadSummary>) =>
  Function.memoize((threads: Workspace['threads']) => ({
    members: titles(members),
    threads: titles(threads),
  })),
)

export type BoardPeople = ReturnType<ReturnType<typeof boardPeople>>
