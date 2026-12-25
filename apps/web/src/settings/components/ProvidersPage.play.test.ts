import { expect, test } from 'bun:test'

import { AccountSignIn } from '@harness/contracts/provider-account'
import type { ProviderUsage } from '@harness/contracts/provider-account'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer, Queue, Ref, Stream } from 'effect'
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

test('a background poll leaves the open menu usable, but the refresh after a change blocks changes', async () => {
  const team = { provider: 'Codex', id: 'team', label: 'Team', windows: [] } as const
  const ops = { provider: 'Codex', id: 'ops', label: 'Ops', windows: [] } as const
  const late = { provider: 'Codex', id: 'late', label: 'Late', windows: [] } as const
  const added = { provider: 'Codex', id: 'new', label: 'New', windows: [] } as const

  await Effect.gen(function* () {
    const reads = yield* Queue.unbounded<Deferred.Deferred<void>>()
    const signedIn = yield* Deferred.make<void>()
    const signedOut = yield* Queue.unbounded<string>()
    const listed = yield* Ref.make<ProviderUsage>({ accounts: [...usage.accounts, team] })

    const page = ProvidersPageNoDeps.pipe(
      Component.provide(
        Layer.mergeAll(
          GetProviderUsage.toLayer(
            Effect.succeed(() =>
              Effect.gen(function* () {
                const read = yield* Deferred.make<void>()

                yield* Queue.offer(reads, read)

                yield* Deferred.await(read)

                return yield* Ref.get(listed)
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
              ).pipe(Stream.concat(Stream.never)),
            ),
          ),
          MakeDefaultAccount.toLayer(Effect.succeed(() => Effect.never)),
          SignOutAccount.toLayer(
            Effect.succeed(({ account }) => Effect.asVoid(Queue.offer(signedOut, account))),
          ),
        ),
      ),
    )

    const play = yield* HtmlPlay.make(page, { live: true, now: null })
    const signOut = HtmlLocator.role('menuitem', { name: 'Sign out' })
    const first = yield* Queue.take(reads)

    yield* Deferred.succeed(first, undefined)

    yield* play.click(HtmlLocator.role('button', { name: 'Options for Team' }))

    yield* play.keydown(HtmlLocator.role('menu'), 'End')

    yield* play.expect(signOut).toHaveAttribute('data-highlighted')

    yield* TestClock.adjust('61 seconds')

    const reorder = yield* Queue.take(reads)

    yield* Ref.set(listed, { accounts: [ops, ...usage.accounts, team] })

    yield* Deferred.succeed(reorder, undefined)

    yield* play.expect(HtmlLocator.role('button', { name: 'Options for Ops' })).toExist()

    yield* play.expect(signOut).toHaveAttribute('data-highlighted')

    yield* TestClock.adjust('61 seconds')

    const poll = yield* Queue.take(reads)

    yield* play.expect(add).toBeDisabled(false)

    yield* play.expect(HtmlLocator.role('status')).toHaveCount(0)

    yield* play.click(work)

    yield* play.click(signOut)

    expect(yield* Queue.take(signedOut)).toBe('same')

    const afterSignOut = yield* Queue.take(reads)

    yield* play.expect(add).toBeDisabled()

    yield* Deferred.succeed(poll, undefined)

    yield* play.expect(add).toBeDisabled()

    yield* Deferred.succeed(afterSignOut, undefined)

    yield* play.expect(add).toBeDisabled(false)

    yield* play.click(add)

    yield* TestClock.adjust('61 seconds')

    const pollDuringSignIn = yield* Queue.take(reads)

    yield* Deferred.succeed(signedIn, undefined)

    yield* play.expect(HtmlLocator.role('dialog')).toHaveCount(0)

    yield* Ref.set(listed, { accounts: [ops, team, late] })

    const refresh = yield* Queue.take(reads)

    yield* Deferred.succeed(pollDuringSignIn, undefined)

    yield* play.expect(add).toBeDisabled()

    yield* play.expect(HtmlLocator.role('button', { name: 'Options for Late' })).toHaveCount(0)

    yield* TestClock.adjust('1 second')

    yield* Ref.set(listed, { accounts: [ops, team, late, added] })

    yield* Deferred.succeed(refresh, undefined)

    yield* play.expect(HtmlLocator.role('button', { name: 'Options for New' })).toExist()

    yield* play.expect(add).toBeDisabled(false)

    yield* TestClock.adjust('61 seconds')

    yield* Queue.take(reads)

    yield* play.expect(add).toBeDisabled(false)
  }).pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer().pipe(Layer.provideMerge(TestClock.layer()))),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})
