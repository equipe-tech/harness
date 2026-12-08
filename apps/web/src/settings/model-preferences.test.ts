import { expect, test } from 'bun:test'

import type { ModelChoice, NewChat } from '@harness/contracts/workspace-rpc'

import { preferredNewChat } from './model-preferences.ts'

const model = (id: string, provider: ModelChoice['provider']): ModelChoice => ({
  id,
  name: id,
  provider,
  thinkingLevels: ['low', 'high'],
  speeds: ['standard'],
})

const data: NewChat = {
  quotas: {},
  host: 'fixture',
  projects: [],
  models: [model('sol', 'Codex'), model('astra', 'Codex'), model('opus', 'Claude')],
  accounts: [],
  model: 'sol',
  thinking: 'low',
  speed: 'standard',
}

const shown = (chat: NewChat) => ({
  models: chat.models.map(({ id }) => id),
  model: chat.model,
  thinking: chat.thinking,
})

test('orders the New chat models by the picker and starts with the default model', () => {
  expect(
    shown(
      preferredNewChat(data, {
        picker: ['opus', 'astra', 'retired'],
        default: { model: 'astra', thinking: 'high', speed: 'standard' },
      }),
    ),
  ).toEqual({ models: ['opus', 'astra'], model: 'astra', thinking: 'high' })
})

test('starts with the first picker model when the server default left the picker', () => {
  expect(shown(preferredNewChat(data, { picker: ['opus'], default: null }))).toEqual({
    models: ['opus'],
    model: 'opus',
    thinking: 'low',
  })
})

test('keeps every model and the server default without model preferences', () => {
  expect(shown(preferredNewChat(data, { picker: null, default: null }))).toEqual({
    models: ['sol', 'astra', 'opus'],
    model: 'sol',
    thinking: 'low',
  })
})
