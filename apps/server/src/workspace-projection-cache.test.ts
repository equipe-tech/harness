import { expect, test } from 'bun:test'

import type { WorkspaceSnapshotData, WorkspaceThreadRow } from '@harness/agent-loop/thread-database'
import { projectThreadStatus } from '@harness/agent-loop/thread-status'
import { ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { noMeterSources } from './workspace-meters.ts'
import { makeWorkspaceProjectionCache } from './workspace-projection-cache.ts'
import { resolveActiveRows } from './workspace-snapshot.ts'
import type { ActiveThreadActivity } from './workspace-snapshot.ts'

const row: WorkspaceThreadRow = {
  id: 'one',
  cwd: '/project',
  project: '/project',
  projectName: 'Project',
  model: 'stub',
  thinking: 'low',
  title: 'First',
  readSequence: 0,
  coordinator: null,
  archivedAt: null,
  pinnedAt: null,
  lifecycle: null,
  lifecycleSequence: 0,
  lastActivityAt: null,
  settledKind: 'Idle',
  completedSequence: null,
  runStartedAt: null,
}

const snapshot = (...rows: Array<WorkspaceThreadRow>): WorkspaceSnapshotData => ({
  rows,
  starts: [],
  checkpoint: { epoch: 'a'.repeat(32), sequence: 12 },
})

const local = ThreadId.make('one')
const external = ThreadId.make('external')
const activeRow = { ...row, settledKind: 'Active' } as const
const externalRow = { ...activeRow, id: external }
const owned = { ...snapshot(activeRow), revision: '1:revision:3' }

const running: ActiveThreadActivity = {
  status: 'Running',
  alert: null,
  runStartedAt: 10,
  lastActivityAt: 20,
  derivedTitle: null,
  lifecycle: null,
  lifecycleSequence: 2,
}

test('shares only matching revisions and checkpoints and otherwise uses snapshot identity', () => {
  const { project, checkpoint } = makeWorkspaceProjectionCache(
    noMeterSources,
    () => Effect.succeed(new Map()),
    1024,
  )

  const original = { ...snapshot(row), revision: '1:revision:2' }
  const hot = Effect.runSync(project(original))
  const changed = { ...original, checkpoint: { epoch: 'a'.repeat(32), sequence: 13 } }
  const advanced = Effect.runSync(project(changed))

  expect(advanced).not.toBe(hot)
  expect(checkpoint(advanced)).toEqual(changed.checkpoint)
  expect(Effect.runSync(project(structuredClone(original)))).toBe(hot)
  expect(Effect.runSync(project({ ...original, revision: '1:revision:3' }))).not.toBe(hot)

  const local = snapshot(row)
  const cached = Effect.runSync(project(local))

  expect(Effect.runSync(project(snapshot(row)))).not.toBe(cached)
  expect(Effect.runSync(project(local))).toBe(cached)

  const unjournaled = { rows: [row], starts: [], revision: '1:revision:2' }
  const separate = Effect.runSync(project(unjournaled))

  expect(checkpoint(separate)).toBeUndefined()
  expect(Effect.runSync(project({ ...unjournaled }))).not.toBe(separate)
})

test('a running list belongs to a single reader and a single uninterrupted ownership interval', () => {
  const owner = { running: new Set([local]), revision: 1 }
  const current = new Map([[local, running]])

  const { project, isSettled, checkpoint } = makeWorkspaceProjectionCache(
    noMeterSources,
    () => Effect.succeed(current),
    1024,
    owner,
  )

  const first = Effect.runSync(project(owned))

  expect(Effect.runSync(project(owned))).toBe(first)
  expect(isSettled(first)).toBe(false)
  expect(checkpoint(first)).toEqual(owned.checkpoint)

  current.set(local, { ...running, lastActivityAt: 25 })

  expect(Effect.runSync(project(structuredClone(owned))).threads[0]?.lastActivityAt).toBe(25)

  owner.revision += 2

  current.set(local, { ...running, lastActivityAt: 30 })

  expect(Effect.runSync(project(owned)).threads[0]?.lastActivityAt).toBe(30)
})

test('a second owner outside the server can exit without advancing the local revision', () => {
  const mixed = { ...snapshot(activeRow, externalRow), revision: '1:revision:4' }

  const current = new Map([
    [local, running],
    [external, running],
  ])

  const { project } = makeWorkspaceProjectionCache(
    noMeterSources,
    () => Effect.succeed(current),
    4096,
    { running: new Set([local]), revision: 1 },
  )

  expect(Effect.runSync(project(mixed)).threads.map(({ status }) => status)).toEqual([
    'Running',
    'Running',
  ])

  current.set(external, { ...running, status: 'Failed' })

  expect(Effect.runSync(project(mixed)).threads.map(({ status }) => status)).toEqual([
    'Running',
    'Failed',
  ])
})

test('retries a failed activity read and a projection assembled across an owner change', () => {
  const owner = { running: new Set([local]), revision: 1 }
  const current = new Map<ThreadId, ActiveThreadActivity>()

  const { project } = makeWorkspaceProjectionCache(
    noMeterSources,
    () =>
      Effect.sync(() => {
        if (current.size > 0 && owner.revision === 1) {
          owner.revision += 2
        }

        return current
      }),
    1024,
    owner,
  )

  expect(Effect.runSync(project(owned)).threads[0]?.status).toBe('Failed')

  current.set(local, running)

  expect(Effect.runSync(project(owned)).threads[0]?.status).toBe('Running')

  current.set(local, { ...running, lastActivityAt: 35 })

  expect(Effect.runSync(project(owned)).threads[0]?.lastActivityAt).toBe(35)
})

test('an unchanged row keeps its summary until its evidence depends on another owner interval', () => {
  const owner = { running: new Set([local]), revision: 1 }
  const ended = ThreadId.make('ended')
  const endedRow = { ...activeRow, id: ended }
  const failed: ActiveThreadActivity = { ...running, status: 'Failed', evidence: 'History' }

  const current = new Map<ThreadId, ActiveThreadActivity>([
    [local, { ...running, evidence: 'LocalOwner' }],
    [ended, failed],
  ])

  const { project } = makeWorkspaceProjectionCache(
    noMeterSources,
    () => Effect.succeed(current),
    1024,
    owner,
  )

  const statuses = (...rows: Array<WorkspaceThreadRow>) =>
    Effect.runSync(project(snapshot(...rows))).threads.map(({ status }) => status)

  expect(statuses(activeRow, endedRow)).toEqual(['Running', 'Failed'])

  current.set(local, { ...running, status: 'Waiting' })

  current.set(ended, { ...failed, status: 'Waiting' })

  expect(statuses(activeRow, endedRow)).toEqual(['Running', 'Failed'])

  owner.revision += 1

  expect(statuses(activeRow, endedRow)).toEqual(['Waiting', 'Failed'])
  expect(statuses(activeRow, { ...endedRow })).toEqual(['Waiting', 'Waiting'])
})

test('a local run that ends while another row is read does not return its earlier summary', () => {
  const owner = { running: new Set([local]), revision: 1 }
  const crashed: ActiveThreadActivity = { ...running, status: 'Failed' }

  const current = new Map<ThreadId, ActiveThreadActivity>([
    [local, { ...running, evidence: 'LocalOwner' }],
    [external, running],
  ])

  let endsDuringRead = false

  const { project } = makeWorkspaceProjectionCache(
    noMeterSources,
    (targets) =>
      Effect.sync(() => {
        const found = new Map(current)

        if (endsDuringRead && targets.some(({ id }) => id === external)) {
          owner.revision += 1

          current.set(local, crashed)
        }

        return found
      }),
    4096,
    owner,
  )

  const statuses = () =>
    Effect.runSync(project(snapshot(activeRow, externalRow))).threads.map(({ status }) => status)

  expect(statuses()).toEqual(['Running', 'Running'])

  endsDuringRead = true

  expect(statuses()).toEqual(['Failed', 'Running'])
})

const activityRow = (...events: ReadonlyArray<object>) => ({
  id: local,
  runEvents: JSON.stringify(
    events.map((data, index) => ({
      sequence: index + 1,
      recordedAt: 100,
      data: JSON.stringify(data),
    })),
  ),
  lastActivityAt: 100,
  derivedTitle: null,
  lifecycle: null,
  lifecycleSequence: events.length,
})

const unexpected = () => Effect.die('Unexpected activity read')

test('a run that ended with a failure is settled by its saved history without an activity probe', () => {
  const failure = { reason: 'ProviderFailed', message: 'Stopped' }

  const ended = activityRow(
    { _tag: 'InputAccepted', inputId: 'input', runId: 'run' },
    { _tag: 'RunEnded', runId: 'run', failure },
  )

  const found = Effect.runSync(
    resolveActiveRows(
      [{ id: local, readSequence: 0 }],
      [ended],
      unexpected,
      unexpected,
      unexpected,
      () => false,
    ),
  )

  expect(found.get(local)).toMatchObject({
    status: 'Failed',
    alert: { kind: 'Failed', reason: 'ProviderFailed' },
    evidence: 'History',
  })
})

test('a run parked on its last worker call is read again once and then keeps its summary', () => {
  const parked = activityRow(
    { _tag: 'InputAccepted', inputId: 'input', runId: 'run' },
    { _tag: 'TaskDelegated', runId: 'run', toolCallId: 'call', worker: 'worker', task: 'Read' },
  )

  const cancelled = { ...activityRow({ _tag: 'RunCancelled', runId: 'run' }), position: 9 }

  const resolve = (current: typeof parked) =>
    Effect.runSync(
      resolveActiveRows(
        [{ id: local, readSequence: 0 }],
        [parked],
        () => Effect.succeed(current),
        () => Effect.succeed(false),
        (_target, history, live) =>
          Effect.succeed({ status: projectThreadStatus(history, 0, live) }),
        () => false,
      ),
    ).get(local)

  expect(resolve(parked)).toMatchObject({ status: 'Running', evidence: 'History' })

  const ended = resolve(cancelled)

  expect(ended?.status).toBe('Idle')
  expect(ended?.position).toBe(9)
  expect(ended?.evidence).toBeUndefined()
})

test('a run that ends between the two activity reads shows the wait of the second read', () => {
  const running = activityRow({ _tag: 'InputAccepted', inputId: 'input', runId: 'run' })

  const waiting = {
    ...activityRow(
      { _tag: 'InputAccepted', inputId: 'input', runId: 'run' },
      { _tag: 'RunEnded', runId: 'run' },
    ),
    waits: ['Deploy'] as const,
  }

  const found = Effect.runSync(
    resolveActiveRows(
      [{ id: local, readSequence: 0 }],
      [running],
      () => Effect.succeed(waiting),
      () => Effect.succeed(false),
      ({ waits }, history, live) =>
        Effect.succeed({ status: projectThreadStatus(history, 0, live, waits) }),
      () => false,
    ),
  )

  expect(found.get(local)).toMatchObject({
    status: 'Running',
    waitingFor: ['Deploy'],
    alert: null,
  })
})
