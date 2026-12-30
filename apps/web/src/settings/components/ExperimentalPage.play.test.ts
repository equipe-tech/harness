import { expect, test } from 'bun:test'

import type { ObserverReport } from '@harness/contracts/observer-report'
import { defaultObserver } from '@harness/contracts/project-decisions'
import type { ObserverSettings } from '@harness/contracts/project-decisions'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadOptions } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer } from 'effect'
import type { Scope } from 'effect'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { TestHost } from 'effect/ui/testing'

import { workspaceHttp, workspaceRequests } from '../../workspace-rpc.test-utils.ts'
import { ExperimentalPage } from './ExperimentalPage.ts'

const requests = workspaceRequests(
  'GetThreadOptions',
  'GetObserverSettings',
  'UpdateObserverSettings',
  'GetBoardSetting',
  'SetBoardSetting',
  'GetObserverReport',
)

const catalog: ThreadOptions = {
  accounts: [],
  models: [
    { id: 'sol', name: 'Sol', provider: 'Codex', thinkingLevels: ['medium', 'high'], speeds: [] },
    {
      id: 'claude-sonnet-5-6',
      name: 'Sonnet 5.6',
      provider: 'Claude',
      thinkingLevels: ['low'],
      speeds: [],
    },
  ],
  model: 'sol',
  thinking: 'high',
  speed: 'standard',
}

const initial: ObserverSettings = { version: 'a', observer: defaultObserver }

const unspent = {
  responses: 0,
  tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
}

const unused: ObserverReport = {
  since: null,
  unmeasured: 0,
  outcomes: [],
  reviews: [],
  observer: unspent,
  guidance: unspent,
  total: unspent,
}

type Reply = Effect.Effect<ObserverSettings, WorkspaceError>

const open = (
  read: () => Reply,
  write: (update: ObserverSettings) => Reply,
  setBoard: (enabled: boolean) => Effect.Effect<boolean, WorkspaceError> = Effect.succeed,
) => {
  const client = workspaceHttp(requests).pipe(
    Layer.provide(
      requests.toLayer({
        GetThreadOptions: () => Effect.succeed(catalog),
        GetObserverSettings: read,
        UpdateObserverSettings: write,
        GetBoardSetting: () => Effect.succeed(false),
        SetBoardSetting: ({ enabled }) => setBoard(enabled),
        GetObserverReport: () => Effect.succeed(unused),
      }),
    ),
  )

  return HtmlPlay.make(ExperimentalPage.pipe(Component.provide(client)), {
    live: true,
    picker: null,
  })
}

const run = <A, E>(program: Effect.Effect<A, E, Scope.Scope | TestHost.TestHost>) =>
  program.pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const board = HtmlLocator.role('switch', { name: 'Show work on a board' })
const toggle = HtmlLocator.role('switch', { name: 'Suggest decisions' })
const models = HtmlLocator.role('combobox', { name: 'Observer model' })
const thinking = HtmlLocator.label('Thinking')
const sol = HtmlLocator.role('option', { name: 'Sol' })
const search = HtmlLocator.placeholder('Search models')
const alert = HtmlLocator.role('alert')

test('saves the observer once, when the model menu closes, with the chosen model and thinking', () =>
  run(
    Effect.gen(function* () {
      const calls: Array<ObserverSettings> = []
      const receipt = yield* Deferred.make<ObserverSettings>()

      const play = yield* open(
        () => Effect.succeed(initial),
        (update) => {
          calls.push(update)

          return Deferred.await(receipt)
        },
      )

      yield* play.expect(models).toHaveText(/Sonnet 5\.6/u)

      yield* play.click(models)

      yield* play.click(sol)

      yield* play.type(thinking, '0')

      expect(calls).toEqual([])

      yield* play.keydown(search, 'Escape')

      yield* play.expect(toggle).toBeDisabled()

      const observer = { enabled: false, model: 'sol', thinking: 'medium' }

      expect(calls).toEqual([{ version: 'a', observer }])

      yield* Deferred.succeed(receipt, { version: 'b', observer })

      yield* play.expect(models).toHaveText(/Sol/u)

      yield* play.expect(toggle).toBeEnabled()
    }),
  ))

test('an unavailable observer can be turned off but not on again until another model replaces it', () =>
  run(
    Effect.gen(function* () {
      const observer = { enabled: true, model: 'retired', thinking: 'minimal' }
      let current: ObserverSettings = { version: 'a', observer }

      const play = yield* open(
        () => Effect.succeed(current),
        (update) => {
          current = { version: 'b', observer: update.observer }

          return Effect.succeed(current)
        },
      )

      yield* play.expect(alert).toHaveText(/retired is unavailable/u)

      yield* play.click(toggle)

      yield* play.expect(toggle).toHaveAttribute('aria-checked', 'false')

      expect(current.observer).toEqual({ ...observer, enabled: false })

      yield* play.expect(toggle).toBeDisabled()
    }),
  ))

test('a refused observer change shows the saved value again and names the failure', () =>
  run(
    Effect.gen(function* () {
      const play = yield* open(
        () => Effect.succeed(initial),
        () => Effect.fail(new WorkspaceError({ reason: 'Busy' })),
      )

      yield* play.click(toggle)

      yield* play.expect(alert).toHaveText(/Could not save observer settings/u)

      yield* play.expect(toggle).toHaveAttribute('aria-checked', 'false')
    }),
  ))

test('turns the board on without touching the observer', () =>
  run(
    Effect.gen(function* () {
      const saved: Array<boolean> = []
      const observers: Array<ObserverSettings> = []

      const play = yield* open(
        () => Effect.succeed(initial),
        (update) => {
          observers.push(update)

          return Effect.succeed(update)
        },
        (enabled) => {
          saved.push(enabled)

          return Effect.succeed(enabled)
        },
      )

      yield* play.click(board)

      yield* play.expect(toggle).toHaveAttribute('aria-checked', 'false')

      expect({ saved, observers }).toEqual({ saved: [true], observers: [] })
    }),
  ))
