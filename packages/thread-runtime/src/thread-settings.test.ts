import { expect, test } from 'bun:test'

import { ModelProvider, retiredModel } from '@harness/agent-loop/model-provider'
import type { ModelCapability } from '@harness/agent-loop/model-provider'
import { Effect, Stream } from 'effect'

import { resolveModelSettings, resolveStoredModelSettings } from './thread-settings.ts'

const capability: ModelCapability = {
  id: 'listed',
  name: 'Listed',
  provider: 'Codex',
  thinkingLevels: ['low'],
  speeds: ['standard'],
  imageInput: false,
  contextWindow: 1024,
}

const provider = ModelProvider.of({
  models: [capability, retiredModel({ ...capability, id: 'retired', name: 'Retired' })],
  stream: () => Stream.empty,
})

const resolve = (
  resolver: typeof resolveModelSettings,
  model: string,
): Promise<{ readonly _tag: string }> =>
  resolver({ model, thinking: 'low', speed: 'standard' }).pipe(
    Effect.provideService(ModelProvider, provider),
    Effect.match({
      onSuccess: () => ({ _tag: 'Resolved' }),
      onFailure: (error) => ({ _tag: error._tag }),
    }),
    Effect.runPromise,
  )

test('runs a saved thread on a retired model but refuses it as a new selection', async () => {
  expect(
    await Promise.all([
      resolve(resolveModelSettings, 'listed'),
      resolve(resolveModelSettings, 'retired'),
      resolve(resolveStoredModelSettings, 'retired'),
    ]),
  ).toEqual([{ _tag: 'Resolved' }, { _tag: 'InvalidModelSelection' }, { _tag: 'Resolved' }])
})
