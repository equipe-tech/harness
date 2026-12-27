import { expect, test } from 'bun:test'

import { shortModelName } from './model-name.ts'

test.each([
  ['Claude Opus 5.6', 'Opus 5.6'],
  ['claude-opus-5-6', 'Opus 5.6'],
  ['claude-haiku-4-5-20251001', 'Haiku 4.5'],
  ['GPT-6.2 Sol', '6.2 Sol'],
  ['gpt-6.2-sol', '6.2 Sol'],
  ['custom-model', 'custom-model'],
])('shortens %s to %s', (name, short) => {
  expect(shortModelName(name)).toBe(short)
})
