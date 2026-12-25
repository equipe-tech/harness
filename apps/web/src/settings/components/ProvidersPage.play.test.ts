import { test } from 'bun:test'

import { AccountSignIn } from '@harness/contracts/provider-account'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { TestHost } from 'effect/ui/testing'

import { GetProviderUsage } from '../../queries/GetProviderUsage.ts'
import { AddAccount, MakeDefaultAccount, SignOutAccount } from '../provider-accounts.ts'
import { ProvidersPageNoDeps } from './ProvidersPage.ts'

const usage = {
  accounts: [
    { provider: 'Codex', id: 'same', label: 'Work', windows: [] },
    { provider: 'Claude', id: 'same', label: 'Personal', windows: [] },
  ],
} as const

const work = HtmlLocator.role('button', { name: 'Options for Work' })
const add = HtmlLocator.role('button', { name: 'Add Codex account' })

test('a refused sign-out restores only the targeted provider and blocks changes through refresh', async () => {
  await Effect.gen(function* () {
    const change = yield* Deferred.make<void, WorkspaceError>()
    const refresh = yield* Deferred.make<void>()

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
    const personal = HtmlLocator.role('button', { name: 'Options for Personal' })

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

test('a background poll keeps the open menu, but the refresh after a sign-in blocks changes', async () => {
  await Effect.gen(function* () {
    const reads = yield* Queue.unbounded<Deferred.Deferred<void>>()
    const signedIn = yield* Deferred.make<void>()

    const page = ProvidersPageNoDeps.pipe(
      Component.provide(
        Layer.mergeAll(
          GetProviderUsage.toLayer(
            Effect.succeed(() =>
              Effect.gen(function* () {
                const read = yield* Deferred.make<void>()

                yield* Queue.offer(reads, read)

                yield* Deferred.await(read)

                return usage
              }),
            ),
          ),
          AddAccount.toLayer(
            Effect.succeed(() =>
              Stream.fromEffect(
                Effect.as(
                  Deferred.await(signedIn),
                  AccountSignIn.cases.SignedIn.make({
                    account: { provider: 'Codex', id: 'new', label: 'New' },
                  }),
                ),
              ),
            ),
          ),
          MakeDefaultAccount.toLayer(Effect.succeed(() => Effect.never)),
          SignOutAccount.toLayer(Effect.succeed(() => Effect.never)),
        ),
      ),
    )

    const play = yield* HtmlPlay.make(page, { live: true, now: null })
    const signOut = HtmlLocator.role('menuitem', { name: 'Sign out' })
    const first = yield* Queue.take(reads)

    yield* Deferred.succeed(first, undefined)

    yield* play.click(work)

    yield* TestClock.adjust('61 seconds')

    const poll = yield* Queue.take(reads)

    yield* play.expect(signOut).toExist()

    yield* play.expect(add).toBeDisabled(false)

    yield* play.expect(HtmlLocator.role('status')).toHaveCount(0)

    yield* Deferred.succeed(poll, undefined)

    yield* play.keydown(signOut, 'Escape')

    yield* play.click(add)

    yield* Deferred.succeed(signedIn, undefined)

    yield* play.expect(HtmlLocator.role('dialog')).toHaveCount(0)

    const refresh = yield* Queue.take(reads)

    yield* play.expect(add).toBeDisabled()

    yield* Deferred.succeed(refresh, undefined)

    yield* play.expect(add).toBeDisabled(false)
  }).pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer().pipe(Layer.provideMerge(TestClock.layer()))),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})
