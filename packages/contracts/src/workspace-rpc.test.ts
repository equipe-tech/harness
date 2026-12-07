import { expect, test } from 'bun:test'

import { Schema } from 'effect'

import { ModelChoice } from './workspace-rpc.ts'

test('reads a model choice from a server that sends no context window', () => {
  const choice = {
    id: 'sol',
    name: 'Sol',
    provider: 'Codex',
    thinkingLevels: ['low'],
    speeds: ['standard'],
  } as const

  expect(Schema.decodeUnknownSync(ModelChoice)(choice)).toEqual(choice)
})
