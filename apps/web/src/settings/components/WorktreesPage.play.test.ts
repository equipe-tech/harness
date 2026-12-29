import { expect, test } from 'bun:test'

import type {
  CleanStorage,
  StorageEntry,
  StoragePolicy,
  StorageReport,
} from '@harness/contracts/workspace-repair'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay, HtmlScene } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { button } from '../../projects/components/project-dialog-play.test-utils.ts'
import { GetStorage } from '../../queries/GetStorage.ts'
import { CleanWorktree, SetStoragePolicy, WorktreesPageNoDeps } from './WorktreesPage.ts'

const archived: StorageEntry = {
  project: '/work/atlas',
  path: '/trees/one',
  branch: 'fix/tabs',
  state: 'Archived',
  bytes: 1_048_576,
  eligible: true,
  snapshot: null,
  revision: 'first',
}

const initial: StorageReport = {
  hours: 0,
  snapshotChanges: false,
  freeBytes: 1_073_741_824,
  entries: [archived],
  events: [],
}

const defaults = { newWorktree: true, fromRemote: false }

const review = button('Clean up /trees/one')
const confirm = button('Remove worktree')
const refresh = button('Refresh storage')
const retention = HtmlLocator.role('combobox', { name: 'Automatic cleanup' })
const snapshots = HtmlLocator.role('switch', { name: 'Snapshot changes' })

test('totals sizes per project without offering cleanup for active, orphaned or protected worktrees', () => {
  HtmlScene.start(WorktreesPageNoDeps, { live: true, defaults })
    .loaded('report', {
      ...initial,
      entries: [
        archived,
        { ...archived, state: 'Active', path: '/two', bytes: 2_097_152 },
        { ...archived, project: '/work/other', path: '/locked', eligible: false, bytes: null },
        { ...archived, project: '/work/other', path: '/lost', state: 'Orphan', bytes: 512 },
      ],
    })
    .expect(Locator.text('3 MiB'))
    .toExist()
    .expect(Locator.text('512 B measured'))
    .toExist()
    .expect(Locator.text('1 GiB free'))
    .toExist()
    .expect(button('Clean up /two'))
    .toBeAbsent()
    .expect(button('Clean up /lost'))
    .toBeAbsent()
    .expect(button('Clean up /locked'))
    .toBeAbsent()
    .click(review)
    .expectNone()
    .click(button('Cancel'))
    .expectNone()
    .expect(confirm)
    .toBeAbsent()
    .click(review)
    .loaded('report', { ...initial, entries: [{ ...archived, revision: 'later' }] })
    .expect(confirm)
    .toBeAbsent()
})

const pageFor = (
  read: Effect.Effect<StorageReport, WorkspaceError>,
  save: (policy: StoragePolicy) => Effect.Effect<void, WorkspaceError>,
  cleanup: (target: CleanStorage) => Effect.Effect<void, WorkspaceError>,
) =>
  WorktreesPageNoDeps.pipe(
    Component.provide(
      Layer.mergeAll(
        GetStorage.toLayer(Effect.succeed(() => read)),
        SetStoragePolicy.toLayer(Effect.succeed(save)),
        CleanWorktree.toLayer(Effect.succeed(cleanup)),
      ),
    ),
  )

const host = TestHost.layer().pipe(Layer.provideMerge(TestClock.layer()))

test('reads only on live entry or request and drops a failed refresh instead of authorizing stale cleanup', () =>
  Effect.gen(function* () {
    const next = yield* Deferred.make<StorageReport, WorkspaceError>()
    let reads = 0

    const page = pageFor(
      Effect.suspend(() => {
        reads += 1

        return reads === 2 ? Deferred.await(next) : Effect.succeed(initial)
      }),
      () => Effect.die('unexpected save'),
      () => Effect.die('unexpected cleanup'),
    )

    const play = yield* HtmlPlay.make(page, { live: false, defaults })

    yield* play.expect(refresh).toBeAbsent()

    expect(reads).toBe(0)

    play.root.setProps({ live: true, defaults })

    yield* play.expect(review).toExist()

    yield* TestClock.adjust('30 minutes')

    yield* TestHost.setVisible(false)

    yield* TestHost.setVisible(true)

    expect(reads).toBe(1)

    yield* play.click(review)

    yield* play.click(refresh)

    yield* play.expect(confirm).toBeAbsent()

    yield* play.expect(review).toBeDisabled()

    yield* Deferred.fail(next, new WorkspaceError({ reason: 'Unavailable' }))

    yield* play.expect(HtmlLocator.role('alert')).toExist()

    yield* play.expect(review).toBeAbsent()

    yield* play.click(refresh)

    yield* play.expect(review).toBeDisabled(false)

    yield* play.expect(confirm).toBeAbsent()
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise))

test('preserves opt-in snapshots across Keep and immediate cleanup and rolls back a rejected change', () =>
  Effect.gen(function* () {
    let report = initial
    const saved: Array<StoragePolicy> = []
    const first = yield* Deferred.make<void>()
    const reread = yield* Deferred.make<StorageReport>()

    const page = pageFor(
      Effect.suspend(() => (saved.length === 1 ? Deferred.await(reread) : Effect.succeed(report))),
      (policy) =>
        Effect.gen(function* () {
          saved.push(policy)

          if (saved.length === 1) {
            yield* Deferred.await(first)
          }

          if (policy.hours === 24) {
            return yield* new WorkspaceError({ reason: 'ReadOnly' })
          }

          report = { ...report, ...policy }
        }),
      () => Effect.die('unexpected cleanup'),
    )

    const play = yield* HtmlPlay.make(page, { live: true, defaults })

    yield* play.expect(snapshots).toHaveAttribute('aria-checked', 'false')

    yield* play.click(snapshots)

    yield* play.expect(snapshots).toBeDisabled()

    yield* play.expect(review).toBeDisabled()

    yield* Deferred.succeed(first, undefined)

    yield* play.expect(refresh).toHaveAttribute('aria-busy', 'true')

    yield* play.expect(snapshots).toHaveAttribute('aria-checked', 'true')

    yield* Deferred.succeed(reread, report)

    yield* play.expect(snapshots).toBeDisabled(false)

    yield* play.click(retention)

    yield* play.click(HtmlLocator.role('option', { name: 'Keep' }))

    yield* play.expect(retention).toHaveText('Keep')

    yield* play.expect(retention).toBeDisabled(false)

    yield* play.click(retention)

    yield* play.click(HtmlLocator.role('option', { name: 'Immediately' }))

    yield* play.expect(retention).toBeDisabled(false)

    yield* play.click(retention)

    yield* play.click(HtmlLocator.role('option', { name: '1 day' }))

    yield* play.expect(HtmlLocator.role('alert')).toExist()

    yield* play.expect(retention).toHaveText('Immediately')

    yield* play.expect(snapshots).toHaveAttribute('aria-checked', 'true')

    expect(saved).toEqual([
      { hours: 0, snapshotChanges: true },
      { hours: 'Keep', snapshotChanges: true },
      { hours: 0, snapshotChanges: true },
      { hours: 24, snapshotChanges: true },
    ])
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise))

test('binds cleanup to the reviewed revision and reloads the report on both conflict and success', () =>
  Effect.gen(function* () {
    const other = { ...archived, path: '/trees/two' }
    const calls: Array<CleanStorage> = []
    let report: StorageReport = { ...initial, entries: [archived, other] }

    const page = pageFor(
      Effect.sync(() => report),
      () => Effect.die('unexpected save'),
      (target) =>
        Effect.gen(function* () {
          calls.push(target)

          if (target.revision === 'first') {
            report = { ...report, entries: [{ ...archived, revision: 'second' }, other] }

            return yield* new WorkspaceError({ reason: 'WorktreeConflict' })
          }

          report = {
            ...report,
            entries: [other],
            events: [{ action: 'Removed', at: 42, path: target.path, detail: 'Reclaimed 1 MiB' }],
          }
        }),
    )

    const play = yield* HtmlPlay.make(page, { live: true, defaults })

    yield* play.click(review)

    play.root.send({ _tag: 'ConfirmedCleanup', target: { path: '/trees/two', revision: 'first' } })

    yield* play.expect(confirm).toExist()

    yield* play.click(confirm)

    yield* play.expect(HtmlLocator.role('alert')).toExist()

    yield* play.expect(confirm).toBeAbsent()

    yield* play.click(review)

    yield* play.expect(Locator.text('Revision: second')).toExist()

    play.root.send({ _tag: 'ConfirmedCleanup', target: { path: '/trees/one', revision: 'first' } })

    yield* play.click(confirm)

    yield* play.expect(Locator.text('Reclaimed 1 MiB')).toExist()

    yield* play.expect(review).toBeAbsent()

    yield* play.expect(HtmlLocator.role('alert')).toBeAbsent()

    expect(calls).toEqual([
      { path: '/trees/one', revision: 'first' },
      { path: '/trees/one', revision: 'second' },
    ])
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise))
