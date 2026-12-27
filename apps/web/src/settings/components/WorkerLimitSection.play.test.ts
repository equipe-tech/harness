import { expect, test } from 'bun:test'

import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer } from 'effect'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { TestHost } from 'effect/ui/testing'

import { GetWorkerLimit } from '../../queries/GetWorkerLimit.ts'
import { workspaceHttp, workspaceRequests } from '../../workspace-rpc.test-utils.ts'
import { WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'
import { SetWorkerLimit, WorkerLimitSectionNoDeps } from './WorkerLimitSection.ts'

const field = HtmlLocator.role('textbox', { name: 'Parallel workers' })
const save = HtmlLocator.role('button', { name: 'Save parallel workers' })
const alert = HtmlLocator.role('alert')

const sectionFor = (
  read: () => number,
  write: (limit: number) => Effect.Effect<number, WorkspaceError>,
) =>
  WorkerLimitSectionNoDeps.pipe(
    Component.provide(
      Layer.mergeAll(
        GetWorkerLimit.toLayer(Effect.succeed(() => Effect.sync(read))),
        SetWorkerLimit.toLayer(Effect.succeed(({ limit }) => write(limit))),
      ),
    ),
  )

test('keeps a rejected draft for a retry and never sends a limit out of range', async () => {
  const sent: Array<number> = []
  let saved = 16

  const section = sectionFor(
    () => saved,
    (limit) =>
      Effect.suspend(() => {
        sent.push(limit)

        if (sent.length === 1) {
          return Effect.fail(new WorkspaceError({ reason: 'Unavailable' }))
        }

        saved = limit

        return Effect.succeed(limit)
      }),
  )

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(section, { live: true })

    yield* play.expect(field).toHaveValue('16')

    yield* play.type(field, '125')

    yield* play.expect(save).toBeDisabled()

    yield* play.keydown(field, 'Enter')

    yield* play.type(field, '124')

    yield* play.click(save)

    yield* play.expect(alert).toHaveCount(1)

    yield* play.expect(field).toHaveValue('124')

    yield* play.click(save)

    yield* play.expect(alert).toHaveCount(0)

    yield* play.expect(save).toHaveCount(0)

    yield* play.expect(field).toHaveValue('124')
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)

  expect(sent).toEqual([124, 124])
})

test('saves the shown limit again after another window changed it', async () => {
  let saved = 16

  const section = sectionFor(
    () => saved,
    (limit) =>
      Effect.sync(() => {
        saved = limit

        return limit
      }),
  )

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(section, { live: true })

    yield* play.expect(field).toHaveValue('16')

    saved = 32

    yield* play.type(field, '16')

    yield* play.click(save)

    yield* play.expect(save).toHaveCount(0)
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)

  expect(saved).toBe(16)
})

test('keeps a newer draft when an earlier save finishes and drops a failed one on Escape', async () => {
  const release = Deferred.makeUnsafe<void>()
  const sent: Array<number> = []
  let saved = 16

  const section = sectionFor(
    () => saved,
    (limit) =>
      Effect.gen(function* () {
        sent.push(limit)

        if (limit === 12) {
          return yield* new WorkspaceError({ reason: 'Unavailable' })
        }

        yield* Deferred.await(release)

        saved = limit

        return limit
      }),
  )

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(section, { live: true })

    yield* play.type(field, '11')

    yield* play.click(save)

    yield* play.type(field, '12')

    yield* play.expect(save).toBeDisabled()

    yield* Deferred.succeed(release, undefined)

    yield* play.expect(save).toBeDisabled(false)

    yield* play.expect(field).toHaveValue('12')

    yield* play.click(save)

    yield* play.expect(alert).toHaveCount(1)

    yield* play.keydown(field, 'Escape')

    yield* play.expect(alert).toHaveCount(0)

    yield* play.expect(field).toHaveValue('11')
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)

  expect(sent).toEqual([11, 12])
})

test('explains that a server without the setting is outdated', async () => {
  const older = workspaceRequests('GetServerStatus')

  const client = WorkspaceClient.layer.pipe(
    Layer.provide(workspaceHttp(older)),
    Layer.provide(
      older.toLayer({
        GetServerStatus: () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
      }),
    ),
  )

  const section = WorkerLimitSectionNoDeps.pipe(
    Component.provide(
      Layer.mergeAll(GetWorkerLimit.layer, SetWorkerLimit.layer).pipe(Layer.provide(client)),
    ),
  )

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(section, { live: true })

    yield* play
      .expect(alert)
      .toHaveText('The Harness server is older than this page. Update it, then try again.')
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)
})
