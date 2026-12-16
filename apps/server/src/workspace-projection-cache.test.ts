import { expect, test } from 'bun:test'

import type { WorkspaceSnapshotData, WorkspaceThreadRow } from '@harness/agent-loop/thread-database'
import { ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { noMeterSources } from './workspace-meters.ts'
import { makeWorkspaceProjectionCache } from './workspace-projection-cache.ts'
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

const settled = () =>
  makeWorkspaceProjectionCache(noMeterSources, () => Effect.succeed(new Map()), 1024)

test('keeps the recently used reader projection by identity when a third snapshot arrives', () => {
  const { project, checkpoint } = settled()
  const first = snapshot(row)
  const second = { ...snapshot(row), checkpoint: { epoch: 'b'.repeat(32), sequence: 18 } }
  const hot = Effect.runSync(project(first))
  const cold = Effect.runSync(project(second))

  expect(cold).not.toBe(hot)
  expect(Effect.runSync(project(first))).toBe(hot)

  Effect.runSync(project(snapshot({ ...row, title: 'Changed' })))

  expect(Effect.runSync(project(first))).toBe(hot)
  expect(Effect.runSync(project(second))).not.toBe(cold)
  expect(checkpoint(cold)).toEqual(second.checkpoint)
  expect(checkpoint(hot)).toEqual(first.checkpoint)
})

test('evicts by combined string weight even when both reader projections fit by count', () => {
  const { project } = settled()
  const first = snapshot({ ...row, projectName: 'a'.repeat(180) })
  const second = snapshot({ ...row, projectName: 'b'.repeat(180) })
  const before = Effect.runSync(project(first))

  expect(Effect.runSync(project(first))).toBe(before)

  const after = Effect.runSync(project(second))

  expect(Effect.runSync(project(second))).toBe(after)

  const survivor = Effect.runSync(project(first))

  expect(survivor).not.toBe(before)

  const small = snapshot(row)
  const added = Effect.runSync(project(small))

  expect(Effect.runSync(project(first))).toBe(survivor)
  expect(Effect.runSync(project(small))).toBe(added)
})

test('returns oversize lists with their checkpoint without retaining them or displacing a hot list', () => {
  const { project, checkpoint } = settled()
  const small = snapshot(row)
  const hot = Effect.runSync(project(small))
  const name = '長'.repeat(320)
  const large = snapshot(row, { ...row, id: 'two', projectName: name })
  const full = Effect.runSync(project(large))
  const again = Effect.runSync(project(large))

  expect(again.threads.map(({ id, projectName }) => [id, projectName])).toEqual([
    ['one', 'Project'],
    ['two', name],
  ])

  expect(checkpoint(again)).toEqual(large.checkpoint)
  expect(again.threads).not.toBe(full.threads)
  expect(Effect.runSync(project(small))).toBe(hot)
})

test('resolves activity again for the same snapshot when a live run loses its owner', () => {
  const active = snapshot({ ...row, settledKind: 'Active' })
  const id = ThreadId.make('one')

  const activity: ActiveThreadActivity = {
    status: 'Running',
    alert: null,
    runStartedAt: 10,
    lastActivityAt: 20,
    derivedTitle: null,
  }

  const current = new Map([[id, activity]])

  const { project } = makeWorkspaceProjectionCache(
    noMeterSources,
    () => Effect.succeed(current),
    1024,
  )

  expect(Effect.runSync(project(active)).threads[0]?.status).toBe('Running')

  current.set(id, { ...activity, status: 'Failed' })

  expect(Effect.runSync(project(active)).threads[0]?.status).toBe('Failed')
})

test('shares only matching revisions and checkpoints and otherwise uses snapshot identity', () => {
  const { project, checkpoint } = settled()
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
