import { test } from 'bun:test'

import type { ThreadRules } from '@harness/contracts/thread-lifecycle'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { TestHost } from 'effect/ui/testing'

import { GetThreadRules } from '../../queries/GetThreadRules.ts'
import { GetWorkerLimit } from '../../queries/GetWorkerLimit.ts'
import { ThreadRulesSectionNoDeps, UpdateThreadRule } from './ThreadRulesSection.ts'
import { SetWorkerLimit } from './WorkerLimitRow.ts'

const on: ThreadRules = { inactivityDays: null, merged: false, coordination: true }
const off: ThreadRules = { ...on, coordination: false }
const collaboration = HtmlLocator.role('switch', { name: 'Let agents work with other threads' })

const section = (
  read: Effect.Effect<ThreadRules, WorkspaceError>,
  save: Effect.Effect<ThreadRules, WorkspaceError>,
) =>
  ThreadRulesSectionNoDeps.pipe(
    Component.provide(
      Layer.mergeAll(
        GetThreadRules.toLayer(Effect.succeed(() => read)),
        UpdateThreadRule.toLayer(Effect.succeed(() => save)),
        GetWorkerLimit.toLayer(Effect.succeed(() => Effect.succeed(16))),
        SetWorkerLimit.toLayer(Effect.succeed(() => Effect.die('unexpected limit'))),
      ),
    ),
  )

const play = <A, E>(program: Effect.Effect<A, E, TestHost.TestHost>) =>
  program.pipe(
    Effect.provide(TestHost.layer()),
    Effect.provide(TestClock.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

test('shows a pending change at once and takes it back when the save fails', () =>
  play(
    Effect.gen(function* () {
      const saved = yield* Deferred.make<ThreadRules, WorkspaceError>()

      const page = yield* HtmlPlay.make(section(Effect.succeed(on), Deferred.await(saved)), {
        live: true,
      })

      yield* page.click(collaboration)

      yield* page.expect(collaboration).toHaveAttribute('aria-checked', 'false')

      yield* page.expect(collaboration).toBeDisabled()

      yield* Deferred.fail(saved, new WorkspaceError({ reason: 'Unavailable' }))

      yield* page.expect(collaboration).toHaveAttribute('aria-checked', 'true')

      yield* page.expect(collaboration).toBeDisabled(false)
    }).pipe(Effect.scoped),
  ))

test('reports rules that failed to load once and keeps the worker limit', () =>
  play(
    Effect.gen(function* () {
      const failed = Effect.fail(new WorkspaceError({ reason: 'Unavailable' }))
      const page = yield* HtmlPlay.make(section(failed, failed), { live: true })

      yield* page.expect(HtmlLocator.role('alert')).toHaveCount(1)

      yield* page
        .expect(HtmlLocator.role('textbox', { name: 'Parallel workers' }))
        .toHaveValue('16')
    }).pipe(Effect.scoped),
  ))

test('follows a change from another window without blocking an edit during the read', () =>
  play(
    Effect.gen(function* () {
      const late = yield* Deferred.make<ThreadRules>()
      let read: Effect.Effect<ThreadRules> = Effect.succeed(off)

      const page = yield* HtmlPlay.make(
        section(
          Effect.suspend(() => read),
          Effect.succeed(off),
        ),
        { live: true },
      )

      yield* page.expect(collaboration).toHaveAttribute('aria-checked', 'false')

      read = Effect.succeed(on)

      yield* TestClock.adjust('5 seconds')

      yield* page.expect(collaboration).toHaveAttribute('aria-checked', 'true')

      read = Deferred.await(late)

      yield* TestClock.adjust('5 seconds')

      yield* page.expect(collaboration).toBeDisabled(false)

      yield* page.click(collaboration)

      yield* page.expect(collaboration).toHaveAttribute('aria-checked', 'false')

      yield* Deferred.succeed(late, on)

      yield* TestHost.settle

      yield* page.expect(collaboration).toHaveAttribute('aria-checked', 'false')
    }).pipe(Effect.scoped),
  ))
