import { expect, test } from 'bun:test'

import { Effect } from 'effect'

import { thread } from './agent-loop.fixture.ts'
import type { CellTool } from './cell-protocol.ts'
import { CellStream, compileCellRuntime, openCellWorker } from './cell-runtime.ts'

const discover = (source: string, tools: ReadonlyArray<CellTool>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { wasm } = yield* compileCellRuntime

        const worker = yield* openCellWorker(
          { wasm, source, tools },
          new Map(),
          thread,
          new CellStream(),
        )

        return yield* worker.receive
      }),
    ).pipe(Effect.timeout('30 seconds')),
  )

test('finds documentation-only terms and exact punctuation names before exhausting the ranked quota', async () => {
  const result = await discover(
    `
    const hits = options => api(options).map(hit=>hit.name)
    const ranked = hits({query:"pterodactyl"})
    const exact = hits({query:"📘"})
    const scoped = hits({query:"📘",namespace:"track"})
    for (let i=3;i<31;i++) hits({query:"missing"});
    const last = hits({query:"pterodactyl"})
    let exceeded = false
    try { api({query:"pterodactyl"}) } catch(error) {exceeded = error instanceof RangeError}
    [ranked,exact,scoped,last,exceeded,api("📘")]
  `,
    [
      { name: 'track.list', help: 'tools.track.list()\nList orders' },
      { name: 'track.get', help: 'tools.track.get()\nFind one pterodactyl' },
      { name: '📘', help: 'Book' },
    ],
  )

  expect(result).toEqual({
    _tag: 'Done',
    value: '[["track.get"],["📘"],[],["track.get"],true,"Book"]',
  })
})

test('rejects oversized unknown keys before transfer and limits exact help by cumulative UTF-8 bytes', async () => {
  const result = await discover(
    `
    const missing = 'x'.repeat(1024*1024)
    for (let n=0;n<9;n++) {
      try { api(missing) } catch(e) { if (e instanceof RangeError) throw e }
    }
    let count = 0
    let exceeded = false
    try {
      for (;count<10;count++) api('a')
    } catch (e) { exceeded = e instanceof RangeError }
    [count,exceeded]
  `,
    [{ name: 'a', help: 'é'.repeat(512 * 1024) }],
  )

  expect(result).toEqual({ _tag: 'Done', value: '[7,true]' })
})

test('charges an over-budget ranked request before validating the search options', async () => {
  const result = await discover(
    `
    for (let n=0;n<8;n++) api('a');
    let answer = "unexpected";
    try { api({}) } catch(e) { answer = e.name }
    answer
  `,
    [{ name: 'a', help: 'x'.repeat(1_048_431) }],
  )

  expect(result).toEqual({ _tag: 'Done', value: 'RangeError' })
})

test('charges rejected UTF-8 writes to storage without consuming discovery or staging a value', async () => {
  const result = await discover(
    `
    const key = "é".repeat(129);
    const value = "é".repeat(130878);
    let rejected = 0;
    for (let i=0; i<32; i++) {
      try { store(key, value) } catch (error) {
        if (error instanceof RangeError) rejected++;
      }
    }
    let exhausted = false;
    try { load("x") } catch (error) { exhausted = error instanceof RangeError }
    [rejected, exhausted, api("read")]
  `,
    [{ name: 'read', help: 'Read one file.' }],
  )

  expect(result).toEqual({ _tag: 'Done', value: '[32,true,"Read one file."]' })
})
