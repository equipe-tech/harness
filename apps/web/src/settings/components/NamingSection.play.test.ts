import { expect, test } from 'bun:test'

import type { NamingSettings, NewChat } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Queue } from 'effect'
import { TestClock } from 'effect/testing'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { TestHost } from 'effect/ui/testing'

import { GetNamingSettings } from '../../queries/GetNamingSettings.ts'
import { GetNewChat } from '../../queries/GetNewChat.ts'
import { NamingSectionNoDeps, UpdateNamingSetting } from './NamingSection.ts'

const choices: NewChat = {
  host: 'fixture',
  projects: [],
  quotas: {},
  accounts: [],
  models: [
    { id: 'sol', name: 'Sol', provider: 'Codex', thinkingLevels: [], speeds: [] },
    { id: 'fable', name: 'Fable', provider: 'Claude', thinkingLevels: [], speeds: [] },
  ],
  model: 'sol',
  thinking: 'low',
  speed: 'standard',
}

const model = HtmlLocator.role('combobox', { name: 'Naming model' })

type NamingStore = { settings: NamingSettings }

const sectionFor = (
  store: NamingStore,
  catalog: Effect.Effect<NewChat> = Effect.succeed(choices),
) =>
  NamingSectionNoDeps.pipe(
    Component.provide(
      Layer.mergeAll(
        GetNewChat.toLayer(Effect.succeed(() => catalog)),
        GetNamingSettings.toLayer(Effect.succeed(() => Effect.sync(() => store.settings))),
        UpdateNamingSetting.toLayer(
          Effect.succeed(({ change }) =>
            Effect.sync(() => {
              store.settings = { ...store.settings, [change.field]: change.value }

              return store.settings
            }),
          ),
        ),
      ),
    ),
  )

test('a title edit from a stale tab shows the model reset by another tab', async () => {
  const store: NamingStore = { settings: { automaticTitles: false } }

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(sectionFor(store), { live: true, picker: null })
    const titles = HtmlLocator.role('switch', { name: 'Automatic thread titles' })

    yield* play.expect(model).toHaveText('Use conversation model')

    yield* play.click(model)

    yield* play.click(HtmlLocator.role('option', { name: 'Fable' }))

    yield* play.expect(model).toHaveText('Fable')

    expect(store.settings).toEqual({ automaticTitles: false, namingModel: 'fable' })

    store.settings = { automaticTitles: false, namingModel: null }

    yield* play.click(titles)

    yield* play.expect(titles).toHaveAttribute('aria-checked', 'true')

    yield* play.expect(model).toHaveText('Use conversation model')
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)

  expect(store.settings).toEqual({ automaticTitles: true, namingModel: null })
})

test('allows only clearing the saved override while model choices refresh', async () => {
  const store: NamingStore = {
    settings: { automaticTitles: true, namingModel: 'sol' },
  }

  await Effect.gen(function* () {
    const catalog = yield* Queue.unbounded<NewChat>()

    yield* Queue.offer(catalog, choices)

    const play = yield* HtmlPlay.make(sectionFor(store, Queue.take(catalog)), {
      live: true,
      picker: null,
    })

    const other = HtmlLocator.role('option', { name: 'Fable' })

    yield* play.click(model)

    yield* play.expect(other).toHaveAttribute('aria-disabled', false)

    yield* TestHost.setVisible(false)

    yield* TestHost.setVisible(true)

    yield* play.expect(other).toHaveAttribute('aria-disabled', 'true')

    play.root.send({ _tag: 'EditedSettings', change: { field: 'namingModel', value: 'fable' } })

    yield* TestHost.settle

    expect(store.settings.namingModel).toBe('sol')

    yield* play.click(HtmlLocator.role('option', { name: 'Use conversation model' }))
  }).pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer()),
    Effect.provide(TestClock.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(store.settings.namingModel).toBeNull()
})

test('resets an unavailable saved model without changing the other naming settings', async () => {
  const store: NamingStore = {
    settings: { automaticTitles: false, namingModel: 'retired' },
  }

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(sectionFor(store), { live: true, picker: null })

    yield* play.expect(model).toHaveText('Unavailable: retired')

    yield* play.click(model)

    yield* play.click(HtmlLocator.role('option', { name: 'Use conversation model' }))

    yield* play.expect(model).toHaveText('Use conversation model')
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)

  expect(store.settings).toEqual({ automaticTitles: false, namingModel: null })
})

test('offers the models of the picker and still names a saved model outside it', async () => {
  const store: NamingStore = {
    settings: { automaticTitles: true, namingModel: 'fable' },
  }

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(sectionFor(store), { live: true, picker: ['sol'] })

    yield* play.expect(model).toHaveText('Fable')

    yield* play.click(model)

    yield* play.expect(HtmlLocator.role('option', { name: 'Sol' })).toHaveCount(1)

    yield* play.expect(HtmlLocator.role('option', { name: 'Fable' })).toHaveCount(0)
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)
})

test('tells models with the same name apart by provider in a custom picker order', async () => {
  const store: NamingStore = { settings: { automaticTitles: true } }

  const models: NewChat['models'] = [
    { id: 'sol', name: 'Sol', provider: 'Codex', thinkingLevels: [], speeds: [] },
    { id: 'sol-2', name: 'Sol', provider: 'Claude', thinkingLevels: [], speeds: [] },
    { id: 'luna', name: 'Luna', provider: 'Codex', thinkingLevels: [], speeds: [] },
  ]

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(sectionFor(store, Effect.succeed({ ...choices, models })), {
      live: true,
      picker: ['sol', 'sol-2', 'luna'],
    })

    yield* play.click(model)

    yield* play.expect(HtmlLocator.role('option', { name: 'Codex: Sol' })).toHaveCount(1)

    yield* play.expect(HtmlLocator.role('option', { name: 'Luna' })).toHaveCount(1)

    yield* play.click(HtmlLocator.role('option', { name: 'Claude: Sol' }))

    yield* play.expect(model).toHaveText('Claude: Sol')
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)

  expect(store.settings).toEqual({ automaticTitles: true, namingModel: 'sol-2' })
})
