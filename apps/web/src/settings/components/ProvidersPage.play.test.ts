import { test } from 'bun:test'

import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer, Stream } from 'effect'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { TestHost } from 'effect/ui/testing'

import { GetProviderUsage } from '../../queries/GetProviderUsage.ts'
import { AddAccount, MakeDefaultAccount, SignOutAccount } from '../provider-accounts.ts'
import { ProvidersPageNoDeps } from './ProvidersPage.ts'

test('a refused sign-out restores only the targeted provider and blocks changes through refresh', async () => {
  await Effect.gen(function* () {
    const change = yield* Deferred.make<void, WorkspaceError>()
    const refresh = yield* Deferred.make<void>()

    const usage = {
      accounts: [
        { provider: 'Codex', id: 'same', label: 'Work', windows: [] },
        { provider: 'Claude', id: 'same', label: 'Personal', windows: [] },
      ],
    } as const

    const page = ProvidersPageNoDeps.pipe(
      Component.provide(
        Layer.mergeAll(
          GetProviderUsage.toLayer(
            Effect.succeed(() =>
              Effect.gen(function* () {
                if (yield* Deferred.isDone(change)) {
                  yield* Deferred.await(refresh)
                }

                return usage
              }),
            ),
          ),
          AddAccount.toLayer(Effect.succeed(() => Stream.never)),
          MakeDefaultAccount.toLayer(Effect.succeed(() => Effect.never)),
          SignOutAccount.toLayer(Effect.succeed(() => Deferred.await(change))),
        ),
      ),
    )

    const play = yield* HtmlPlay.make(page, { live: true, now: null })
    const work = HtmlLocator.role('button', { name: 'Options for Work' })
    const personal = HtmlLocator.role('button', { name: 'Options for Personal' })
    const add = HtmlLocator.role('button', { name: 'Add Codex account' })

    yield* play.click(work)

    yield* play.click(HtmlLocator.role('menuitem', { name: 'Sign out' }))

    yield* play.expect(work).toHaveCount(0)

    yield* play.expect(personal).toBeDisabled()

    yield* play.expect(add).toBeDisabled()

    yield* Deferred.fail(change, new WorkspaceError({ reason: 'InvalidAccount' }))

    yield* play.expect(HtmlLocator.role('alert')).toHaveCount(1)

    yield* play.expect(work).toBeDisabled()

    yield* Deferred.succeed(refresh, undefined)

    yield* play.expect(work).toBeDisabled(false)

    yield* play.expect(add).toBeDisabled(false)
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)
})
