import { expect, test } from 'bun:test'

import type { ModelChoice } from '@harness/contracts/workspace-rpc'

import { chosenModel } from './model-settings.ts'
import type { ModelSettings } from './model-settings.ts'

const models: ReadonlyArray<ModelChoice> = [
  {
    id: 'sol',
    name: 'Sol',
    provider: 'Codex',
    thinkingLevels: ['low', 'medium', 'high', 'xhigh'],
    speeds: ['standard', 'fast', 'ultrafast'],
    contextWindow: 500_000,
  },
  {
    id: 'astra',
    name: 'Astra',
    provider: 'Codex',
    thinkingLevels: ['low', 'medium', 'high'],
    speeds: ['standard', 'fast'],
    contextWindow: 272_000,
  },
  {
    id: 'opus',
    name: 'Opus',
    provider: 'Claude',
    thinkingLevels: ['off', 'low', 'medium'],
    speeds: ['standard'],
    contextWindow: 200_000,
  },
]

const defaults = { model: 'sol', thinking: 'medium', speed: 'standard' }

const pick = (settings: ModelSettings | null) => {
  const { model, thinking, speed } = chosenModel(models, defaults, settings)

  return { model, thinking, speed }
}

test('keeps a picked model, thinking level, and speed that the model supports', () => {
  expect(pick({ model: 'sol', thinking: 'xhigh', speed: 'ultrafast' })).toEqual({
    model: 'sol',
    thinking: 'xhigh',
    speed: 'ultrafast',
  })
})

test('falls back to settings that the newly picked model supports', () => {
  expect(pick({ model: 'astra', thinking: 'xhigh', speed: 'ultrafast' })).toEqual({
    model: 'astra',
    thinking: 'medium',
    speed: 'fast',
  })

  expect(pick({ model: 'opus', thinking: 'high', speed: 'fast' })).toEqual({
    model: 'opus',
    thinking: 'medium',
    speed: 'standard',
  })
})

test('uses the server defaults before a pick and for a model that is gone', () => {
  expect(pick(null)).toEqual(defaults)

  expect(pick({ model: 'retired', thinking: 'high', speed: 'fast' })).toEqual({
    ...defaults,
    thinking: 'high',
    speed: 'fast',
  })
})
