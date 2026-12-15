import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ProviderUsage } from '@harness/contracts/provider-account'
import type { NewChat } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer } from 'effect'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { TestHost } from 'effect/ui/testing'

import { GetNewChat } from '../../queries/GetNewChat.ts'
import { GetProviderUsage } from '../../queries/GetProviderUsage.ts'
import { ChangeThreadSettings, ThreadModelMenuNoDeps } from './ThreadModelMenu.ts'

const id = ThreadId.make('thread-model')

const model = (name: string) => ({
  id: name.toLowerCase(),
  name,
  provider: 'Codex' as const,
  thinkingLevels: ['low', 'high'],
  speeds: ['standard', 'fast', 'ultrafast'],
})

const choices: NewChat = {
  quotas: {},
  host: 'fixture',
  projects: [],
  models: [model('Sol'), model('Astra')],
  accounts: [
    { provider: 'Codex', id: 'work', label: 'work@example.com' },
    { provider: 'Codex', id: 'personal', label: 'personal@example.com' },
  ],
  model: 'sol',
  thinking: 'low',
  speed: 'standard',
}

test('keeps the account controls of a thread model that is absent from the picker', async () => {
  const sent: Array<unknown> = []

  await Effect.gen(function* () {
    const usage = yield* Deferred.make<ProviderUsage>()

    const menu = ThreadModelMenuNoDeps.pipe(
      Component.provide(
        Layer.mergeAll(
          GetNewChat.toLayer(Effect.succeed(() => Effect.succeed(choices))),
          GetProviderUsage.toLayer(Effect.succeed(() => Deferred.await(usage))),
          ChangeThreadSettings.toLayer(
            Effect.succeed((args) => Effect.sync(() => void sent.push(args))),
          ),
        ),
      ),
    )

    const play = yield* HtmlPlay.make(menu, {
      id,
      provider: 'Codex',
      model: 'sol',
      thinking: 'high',
      speed: 'ultrafast',
      editable: true,
      open: true,
      picker: ['astra'],
    })

    yield* play.expect(HtmlLocator.role('option', { name: 'Sol' })).toHaveCount(0)

    yield* play.expect(HtmlLocator.role('option', { name: 'Astra' })).toHaveCount(1)

    yield* Deferred.succeed(usage, {
      accounts: [
        {
          provider: 'Codex',
          id: 'work',
          label: 'Work',
          windows: [{ window: 300, observedAt: 0, resetsAt: 4_000_000_000_000, usedPercent: 35 }],
        },
      ],
    })

    yield* play.expect(HtmlLocator.role('option', { name: /Astra.*65%/ })).toHaveCount(1)

    yield* play.expect(HtmlLocator.role('radio', { name: /work@example.com.*65%/ })).toHaveCount(1)

    yield* play.click(HtmlLocator.role('radio', { name: 'personal@example.com' }))
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)

  expect(sent).toEqual([
    {
      id,
      provider: 'Codex',
      imageInput: false,
      model: 'sol',
      thinking: 'high',
      speed: 'ultrafast',
      account: 'personal',
      changed: ['account'],
    },
  ])
})
