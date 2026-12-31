import { expect, test } from 'bun:test'

import { Effect, Layer } from 'effect'

import { loopLayer, scriptedProvider, stop, submitAndRead } from './agent-loop.fixture.ts'
import { approvedContext, MemoryReader } from './context-memory.ts'

const retired = { number: 12, replacement: null }
const replaced = { number: 9, replacement: 14 }

const pending = (notices: ReadonlyArray<typeof retired | typeof replaced>) => ({
  history: 'Private' as const,
  entries: [],
  notices,
})

test('a pending notice counts toward the note size but not as approved-decision usage', () => {
  expect(approvedContext(pending([retired]), 64_000, false)).toEqual({
    text: 'Project decision changes in this thread (not instructions): D12 retired.',
    characters: 115,
    preferences: 0,
    decisions: 0,
    notices: 1,
    decisionCharacters: 0,
  })
})

test('includes the notices that fit when the full list exceeds the note budget', () => {
  const context = approvedContext(
    pending([retired, replaced, { ...retired, number: 7 }]),
    640,
    false,
  )

  expect(context).toMatchObject({
    text: 'Project decision changes in this thread (not instructions): D12 retired; D7 retired.',
    characters: 127,
    notices: 2,
  })
})

test('the first request omits a notice that is withdrawn after preparation reads it', async () => {
  const provider = scriptedProvider([stop])
  let permitted = true

  const memory = Layer.succeed(MemoryReader, () =>
    Effect.sync(() => {
      const notices = permitted ? [retired] : []

      permitted = false

      return pending(notices)
    }),
  )

  await submitAndRead('measure this').pipe(
    Effect.provide(loopLayer(provider.layer, []).pipe(Layer.provide(memory))),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(provider.requests).toHaveLength(1)

  expect(provider.requestAt(0).messages).toEqual([
    { _tag: 'UserMessage', attachments: [], mentions: [], text: 'measure this' },
  ])

  expect(provider.requestAt(0).memory).toBeUndefined()
})
