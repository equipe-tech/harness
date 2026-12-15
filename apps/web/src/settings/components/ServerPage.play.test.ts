import { expect, test } from 'bun:test'

import type { ServerStatus } from '@harness/contracts/server-status'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay, HtmlScene } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { GetServerStatus } from '../../queries/GetServerStatus.ts'
import { ServerPageNoDeps } from './ServerPage.ts'

const desktop: ServerStatus = {
  mode: 'Desktop',
  startup: 'Enabled',
  pid: 48_103,
  port: 8787,
  uptimeSeconds: 3700,
  activeRuns: 2,
  memoryBytes: 134_217_728,
  heapBytes: 33_554_432,
  cpuPercent: 117.2,
  diagnostics: null,
}

const service: ServerStatus = { ...desktop, mode: 'Service', pid: 59_102 }
const refresh = HtmlLocator.role('button', { name: 'Refresh server status' })
const links = HtmlLocator.role('link')

test('polls only while live and authorizes native actions from the latest confirmed mode', async () => {
  await Effect.gen(function* () {
    const pending = yield* Deferred.make<ServerStatus, WorkspaceError>()
    let reads = 0

    const page = ServerPageNoDeps.pipe(
      Component.provide(
        GetServerStatus.toLayer(
          Effect.succeed(() => {
            reads += 1

            return reads === 2
              ? Deferred.await(pending)
              : Effect.succeed(reads === 1 ? desktop : service)
          }),
        ),
      ),
    )

    const preview = { live: false, nativeControls: true }
    const play = yield* HtmlPlay.make(page, preview)

    yield* play.expect(refresh).toBeAbsent()

    expect(reads).toBe(0)

    play.root.setProps({ live: true, nativeControls: true })

    yield* play.expect(links).toHaveAttributes({ href: 'harness-service:install', target: false })

    yield* play.expect(Locator.text('Enabled')).toExist()

    yield* play.click(refresh)

    yield* play.expect(links).toHaveCount(0)

    yield* play.expect(refresh).toBeDisabled()

    yield* Deferred.fail(pending, new WorkspaceError({ reason: 'Unavailable' }))

    yield* play.expect(HtmlLocator.role('alert')).toExist()

    yield* play.expect(links).toHaveCount(0)

    yield* TestClock.adjust('5 seconds')

    yield* play.expect(links).toHaveCount(2)

    yield* play
      .expect(Locator.attr('href', 'harness-service:restart'))
      .toHaveAttribute('target', false)

    yield* play
      .expect(Locator.attr('href', 'harness-service:uninstall'))
      .toHaveAttribute('target', false)

    play.root.setProps(preview)

    yield* play.expect(links).toHaveCount(0)

    yield* play.expect(Locator.text('59102')).toBeAbsent()

    yield* TestClock.adjust('10 seconds')

    expect(reads).toBe(3)
  }).pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer().pipe(Layer.provideMerge(TestClock.layer()))),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('uses CLI commands in a browser and for foreground servers even with native controls', () => {
  HtmlScene.start(ServerPageNoDeps, { live: true, nativeControls: false })
    .loaded('status', service)
    .expect(links)
    .toBeAbsent()
    .expect(Locator.text('harness service restart'))
    .toExist()
    .expect(Locator.text('harness service uninstall'))
    .toExist()
    .loaded('status', { ...desktop, mode: 'Foreground' })
    .props({ live: true, nativeControls: true })
    .expect(links)
    .toBeAbsent()
    .expect(Locator.text('harness service install'))
    .toExist()
    .expect(Locator.text('harness service restart'))
    .toBeAbsent()
})
