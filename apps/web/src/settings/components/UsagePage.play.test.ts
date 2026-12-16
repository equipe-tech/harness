import { expect, test } from 'bun:test'

import type { ProviderUsage } from '@harness/contracts/provider-account'
import { WorkspaceError, WorkspaceRpc } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer, Queue } from 'effect'
import { RpcGroup } from 'effect/rpc'
import { TestClock } from 'effect/testing'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { TestHost } from 'effect/ui/testing'

import { GetProviderUsage } from '../../queries/GetProviderUsage.ts'
import { workspaceHttp } from '../../workspace-rpc.test-utils.ts'
import { defaultUsage } from '../usage-preferences.ts'
import { UsagePage } from './UsagePage.ts'

const requests = RpcGroup.make(
  ...Array.from(WorkspaceRpc.requests.values()).filter((rpc) => rpc._tag === 'GetProviderUsage'),
)

const refresh = HtmlLocator.role('button', { name: 'Refresh usage' })

const checked: ProviderUsage = {
  accounts: [],
  issues: [{ provider: 'Claude', status: 'SignedOut' }],
}

const startRefresh = Effect.gen(function* () {
  const reads: Array<boolean> = []

  const poll = yield* Queue.unbounded<ProviderUsage>()

  const reply = yield* Deferred.make<ProviderUsage, WorkspaceError>()

  const client = workspaceHttp(requests).pipe(
    Layer.provide(
      requests.toLayer({
        GetProviderUsage: (request) => {
          reads.push(request?.force ?? false)

          return request?.force ? Deferred.await(reply) : Queue.take(poll)
        },
      }),
    ),
  )

  yield* Queue.offer(poll, { accounts: [] })

  const play = yield* HtmlPlay.make(UsagePage.pipe(Component.provide(client)), {
    surface: 'Settings',
    sidebarVisible: true,
    preferences: defaultUsage,
    saved: true,
    now: 200,
  })

  yield* play.click(refresh)

  yield* play.expect(refresh).toBeDisabled()

  return { play, reads, reply, poll }
})

test('refresh publishes the forced response to shared usage without another read', async () => {
  await Effect.gen(function* () {
    const { play, reads, reply } = yield* startRefresh

    yield* Deferred.succeed(reply, checked)

    yield* TestHost.settle

    expect(reads).toEqual([false, true])

    yield* play.expect(refresh).toBeDisabled(false)

    expect(play.root.entry(GetProviderUsage, {})?.stored).toMatchObject({
      value: checked,
      waiting: false,
    })
  }).pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test.each([
  ['success', Effect.succeed({ accounts: [] })],
  ['failure', Effect.fail(new WorkspaceError({ reason: 'Unavailable' }))],
] as const)('a late refresh %s cannot replace a newer usage poll', async (_, result) => {
  await Effect.gen(function* () {
    const { play, reads, reply, poll } = yield* startRefresh

    yield* Queue.offer(poll, checked)

    yield* TestClock.adjust('1 minute')

    yield* TestHost.settle

    expect(play.root.entry(GetProviderUsage, {})?.stored).toMatchObject({ value: checked })

    yield* Deferred.complete(reply, result)

    yield* play.expect(refresh).toBeDisabled(false)

    yield* play.expect(HtmlLocator.role('alert')).toHaveCount(0)

    expect(reads).toEqual([false, true, false])

    expect(play.root.entry(GetProviderUsage, {})?.stored).toMatchObject({ value: checked })
  }).pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer()),
    Effect.provide(TestClock.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})
