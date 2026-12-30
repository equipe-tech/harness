import { laneKey } from '@harness/contracts/lane-title'
import type { BoardPlan, BoardWorker, ThreadBoard } from '@harness/contracts/thread-board'
import type { WorkerProfile } from '@harness/contracts/worker-profile'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Order } from 'effect'

import { isActiveWorker } from './worker-panel.ts'

export type LaneState = 'Asks' | 'Failed' | 'Working' | 'Planned' | 'NeedsUser' | 'Done'

export type BoardLane = {
  readonly key: string
  readonly title: string
  readonly state: LaneState
  readonly order: number
  readonly after?: ReadonlyArray<string> | undefined
  readonly worker?: ThreadSummary | undefined
  readonly activity?: BoardWorker | undefined
}

type PlanLane = BoardPlan['lanes'][number]

const workerStates: Record<ThreadSummary['status'], LaneState> = {
  Running: 'Working',
  Waiting: 'Asks',
  Failed: 'Failed',
  Done: 'Done',
  Idle: 'Done',
}

const planStates: Record<NonNullable<PlanLane['state']>, LaneState> = {
  planned: 'Planned',
  working: 'Working',
  done: 'Done',
  needs_user: 'NeedsUser',
}

const laneState = ({ state = 'planned' }: PlanLane, worker: ThreadSummary | undefined) =>
  worker === undefined || (state === 'done' && !isActiveWorker(worker))
    ? planStates[state]
    : workerStates[worker.status]

export const boardLanes = (
  { plan, workers: activity }: ThreadBoard,
  workers: ReadonlyArray<ThreadSummary>,
  profiles: ReadonlyArray<WorkerProfile>,
): ReadonlyArray<BoardLane> => {
  const activities = new Map(activity.map((entry) => [entry.id, entry]))
  const names = new Map(profiles.map(({ id, lane }) => [id, lane]))
  const unclaimed = new Set(workers)

  const byAssignment = Order.mapInput(
    Order.Number,
    ({ id }: ThreadSummary) => activities.get(id)?.assignedAt ?? 0,
  )

  const claim = (title: string) => {
    const named = workers.filter(({ id }) => laneKey(names.get(id) ?? '') === laneKey(title))
    const worker = named.find(isActiveWorker) ?? named.toSorted(byAssignment).at(-1)

    for (const entry of named) {
      if (entry === worker || !isActiveWorker(entry)) {
        unclaimed.delete(entry)
      }
    }

    return worker
  }

  const planned = (plan?.lanes ?? []).map((lane, order): BoardLane => {
    const worker = claim(lane.title)

    return {
      key: `lane-${laneKey(lane.title)}`,
      title: lane.title,
      state: laneState(lane, worker),
      order,
      after: lane.after,
      worker,
      activity: worker && activities.get(worker.id),
    }
  })

  const unplanned = [...unclaimed].map((worker): BoardLane => ({
    key: `worker-${worker.id}`,
    title: names.get(worker.id) ?? worker.title,
    state: workerStates[worker.status],
    order: Number.POSITIVE_INFINITY,
    worker,
    activity: activities.get(worker.id),
  }))

  return [...planned, ...unplanned]
}

export const waitsFor = (next: BoardLane, lane: BoardLane) =>
  lane.order < next.order &&
  (next.after === undefined || next.after.some((title) => laneKey(title) === laneKey(lane.title)))

export const lanesNeedingUser = (lanes: ReadonlyArray<BoardLane>) =>
  lanes.filter(
    (lane) =>
      lane.state === 'Asks' ||
      (lane.state === 'NeedsUser' &&
        !lanes.some((entry) => entry.state !== 'Done' && waitsFor(lane, entry))),
  )
