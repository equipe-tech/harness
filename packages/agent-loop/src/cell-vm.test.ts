import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Effect, Schema } from 'effect'

import { imageBase64 } from './attachment.fixture.ts'
import type { HostMessage } from './cell-protocol.ts'
import {
  CellStream,
  CellWorkerFactory,
  compileCellRuntime,
  openCellWorker,
} from './cell-runtime.ts'
import { CellWorkerPool } from './cell-worker-pool.ts'

type Cell = Partial<Omit<Parameters<typeof openCellWorker>[0], 'source'>> & {
  readonly result?: Extract<HostMessage, { _tag: 'Result' }>['result']
  readonly stopAtCall?: true
}

const player = (engine: WebAssembly.Module) =>
  Effect.fnUntraced(function* (
    source: string,
    { result = { _tag: 'Success', value: 'read' }, stopAtCall, ...start }: Cell = {},
  ) {
    const stream = new CellStream()

    const end = yield* Effect.scoped(
      Effect.gen(function* () {
        const worker = yield* openCellWorker(
          { wasm: engine, tools: [], ...start, source },
          new Map(),
          ThreadId.make('vm'),
          stream,
        )

        while (true) {
          const message = yield* worker.receive

          if (message._tag !== 'Call' || stopAtCall) {
            return worker.accept(message)
          }

          yield* worker.send({ _tag: 'Result', id: message.id, result })
        }
      }),
    )

    const yielded = stream.hasCheckpoint
    const images = stream.drainImages('Collected').length

    return { end, output: stream.drain('Collected')?.text, yielded, images }
  })

const patchedEngine = (original: string, replacement: string) =>
  Effect.promise(async () => {
    const engine = Bun.file(new URL(import.meta.resolve('quickjs-wasi/quickjs.wasm')))

    const bytes = Buffer.from(await engine.arrayBuffer())

    Buffer.from(replacement, 'hex').copy(bytes, bytes.indexOf(Buffer.from(original, 'hex')))

    return WebAssembly.compile(bytes)
  })

const onOneThread = <A, E>(
  body: (
    play: ReturnType<typeof player>,
    workers: () => number,
  ) => Effect.Effect<A, E, CellWorkerPool>,
) => {
  let started = 0

  const create = (url: URL) => {
    started++

    return new Worker(url, { smol: true })
  }

  return compileCellRuntime.pipe(
    Effect.flatMap(({ wasm }) => body(player(wasm), () => started)),
    Effect.provide(CellWorkerPool.layer),
    Effect.provideService(CellWorkerFactory, create),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
}

const reused = { wasm: new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)) }
const bootFailure = { _tag: 'Error', message: 'Could not run the JavaScript cell.' } as const
const read = { name: 'read', help: 'Read one file' }

const inspect = `
  const late = typeof globalThis.late;
  await null;
  JSON.stringify([
    late, typeof globalThis.late, typeof leaked, typeof Map, typeof Atomics,
    Object.keys(globalThis), Object.isExtensible(globalThis),
    typeof [].leaked, Object.isFrozen(Array.prototype), " a ".trim(),
    JSON.parse("[1]")[0], Math.max(1, 2),
    await Promise.resolve(3).then(value => value + 1), typeof load("key"),
  ])
`

const pristine = {
  end: {
    _tag: 'Done',
    value:
      '["undefined","undefined","undefined","function","undefined",["performance"],true,"undefined",false,"a",1,2,4,"undefined"]',
  },
  output: undefined,
  yielded: false,
  images: 0,
} as const

test.each([
  ['globals', 'globalThis.leaked = 1; var late = 2; Object.preventExtensions(globalThis); 1'],
  [
    'prototype changes',
    `Array.prototype.leaked = Object.prototype.leaked = 1;
     String.prototype.trim = () => "patched";
     Promise.prototype.then = () => { throw new Error("patched") };
     1`,
  ],
  [
    'frozen and deleted intrinsics',
    `delete globalThis.Map;
     Object.freeze(Array.prototype);
     JSON.parse = () => ["patched"];
     Math.max = () => 9;
     1`,
  ],
  [
    'a queued microtask',
    `({ toJSON() {
       Promise.resolve().then(() => { globalThis.late = 1; text("late") });
       return 1;
     } })`,
  ],
  [
    'an unsettled promise',
    `globalThis.late = new Promise(() => {});
     (async () => { await globalThis.late; text("late") })();
     1`,
  ],
  ['a stored value', 'store("key", "kept"); 1'],
])('a reused VM hides %s from the next cell', (_, source) =>
  onOneThread(
    Effect.fnUntraced(function* (play, workers) {
      yield* play('1')

      const dirty = yield* play(source, reused)
      const next = yield* play(inspect, reused)

      expect(dirty.end).toMatchObject({ _tag: 'Done', value: '1' })
      expect(next).toEqual(pristine)
      expect(workers()).toBe(1)
    }),
  ),
)

const Clocks = Schema.fromJsonString(
  Schema.Struct({
    before: Schema.Number,
    now: Schema.Number,
    after: Schema.Number,
    random: Schema.Array(Schema.Number),
    origin: Schema.Number,
    end: Schema.Number,
  }),
)

const clocks = `
  const before = Date.now();
  const now = performance.now();
  const after = Date.now();
  const random = [Math.random(), Math.random()];
  while (Date.now() <= after);
  text(JSON.stringify({
    before, now, after, random, origin: performance.timeOrigin, end: Date.now(),
  }))
`

test('each cell on a reused VM has its own random sequence and time origin', () =>
  onOneThread(
    Effect.fnUntraced(function* (play, workers) {
      yield* play('1')

      const cells: Array<typeof Clocks.Type> = []

      for (let index = 0; index < 20; index++) {
        const { output } = yield* play(clocks, reused)

        cells.push(yield* Schema.decodeUnknownEffect(Clocks)(output))
      }

      const starts = cells.map(({ origin, now }) => origin + now)

      expect(new Set(cells.flatMap(({ random }) => random)).size).toBe(40)

      expect(cells.every(({ now }) => now >= 0)).toBe(true)

      expect(
        cells.every(({ before, after }, index) => {
          const start = starts[index] ?? 0

          return start > before - 1 && start < after + 1
        }),
      ).toBe(true)

      expect(
        cells.slice(1).every(({ origin }, index) => origin > (cells[index]?.end ?? Infinity) - 0.5),
      ).toBe(true)

      expect(workers()).toBe(1)
    }),
  ))

test('an engine with an unknown random generator gets a fresh VM for each cell', () =>
  onOneThread(
    Effect.fnUntraced(function* () {
      const play = player(yield* patchedEngine('429dbab3fb9492fda225', '429dbab3fb9492fda224'))
      const first = yield* play('globalThis.leaked = 1; Math.random()')
      const second = yield* play('globalThis.leaked = 1; Math.random()')
      const third = yield* play(inspect)
      const fourth = yield* play('1', reused)

      expect(first.end).toMatchObject({ _tag: 'Done', value: expect.stringMatching(/^0\.\d+$/u) })
      expect(second.end).toMatchObject({ _tag: 'Done', value: expect.stringMatching(/^0\.\d+$/u) })
      expect(second.end).not.toEqual(first.end)
      expect(third).toEqual(pristine)
      expect(fourth.end).toEqual(bootFailure)
    }),
  ))

test('an engine trap that the guest catches replaces the VM', () =>
  onOneThread(
    Effect.fnUntraced(function* (_, workers) {
      const play = player(
        yield* patchedEngine(
          '00419c93c700280200200029030020012002200310b10b10f90b0b',
          '00230041106b24000001010101010101010101010101010101010b',
        ),
      )

      yield* play('1')

      const trapped = yield* play(
        'let caught = "none"; try { image(new Uint8Array([1])) } catch (error) { caught = error.name } caught',
        reused,
      )

      const refused = yield* play('1', reused)

      expect(trapped.end).toEqual({ _tag: 'Done', value: 'RuntimeError' })
      expect(refused.end).toEqual(bootFailure)
      expect(workers()).toBe(1)
    }),
  ))

test('a cell that grows memory runs once and its VM is replaced', () =>
  onOneThread(
    Effect.fnUntraced(function* (play, workers) {
      const grow = '"x".repeat(4 * 1024 * 1024).length'

      yield* play('1')

      const replaced = yield* play(`globalThis.leaked = 1; ${grow}`)
      const next = yield* play(inspect, reused)

      yield* play(grow, reused)

      const refused = yield* play('1', reused)

      expect(replaced.end).toEqual({ _tag: 'Done', value: '4194304' })
      expect(next).toEqual(pristine)
      expect(refused.end).toEqual(bootFailure)
      expect(workers()).toBe(1)
    }),
  ))

test('a new tool catalog gets a new VM with only its own tools', () =>
  onOneThread(
    Effect.fnUntraced(function* (play, workers) {
      const source = 'JSON.stringify([api(), Object.keys(tools), typeof leaked])'

      yield* play('1', { tools: [read] })

      yield* play('globalThis.leaked = 1', { tools: [read] })

      const write = { tools: [{ name: 'write', help: 'Write one file' }] }
      const changed = yield* play(source, write)
      const kept = yield* play(source, { ...write, ...reused })
      const refused = yield* play(source, { tools: [read], ...reused })

      expect(changed.end).toEqual({ _tag: 'Done', value: '[["write"],["write"],"undefined"]' })
      expect(kept.end).toEqual(changed.end)
      expect(refused.end).toEqual(bootFailure)
      expect(workers()).toBe(1)
    }),
  ))

test('one worker replaces its VM after many cells without sharing state between them', () =>
  onOneThread(
    Effect.fnUntraced(function* (play, workers) {
      const count = 'text("line"); globalThis.count = (globalThis.count ?? 0) + 1'
      const seen = new Set<string>()

      for (let index = 0; index < 250; index++) {
        seen.add(JSON.stringify(yield* play(count)))
      }

      const shared = workers()
      let last = yield* play('1', reused)

      for (let index = 0; index < 250 && last.end._tag === 'Done'; index++) {
        last = yield* play('1', reused)
      }

      expect(Array.from(seen)).toEqual([
        '{"end":{"_tag":"Done","value":"1"},"output":"line","yielded":false,"images":0}',
      ])

      expect(shared).toBe(1)
      expect(last.end).toEqual(bootFailure)
    }),
  ))

test.each([
  ['throws', '\nthrow new Error("stop")', { _tag: 'Error', message: 'stop', line: 2 }],
  [
    'overflows the engine stack',
    'const dive = () => 1 + dive(); dive()',
    { _tag: 'Error', message: expect.any(String) },
  ],
  ['leaves a call pending', 'tools.read({}); 1', { _tag: 'Done', value: '1' }],
])('a reused VM retires with its worker when a cell %s', (_, source, end) =>
  onOneThread(
    Effect.fnUntraced(function* (play, workers) {
      yield* play('1', { tools: [read] })

      const failed = yield* play(`globalThis.leaked = 1;${source}`, { tools: [read], ...reused })
      const before = workers()
      const next = yield* play(inspect, { tools: [read] })

      expect(failed.end).toMatchObject(end)
      expect(next).toEqual(pristine)
      expect([before, workers()]).toEqual([1, 2])
    }),
  ),
)

test('a busy cell on a reused VM stops at the interrupt and flushes before its worker retires', () =>
  onOneThread(
    Effect.fnUntraced(function* (play, workers) {
      yield* play('1', { tools: [read] })

      const stopped = yield* play('text("before"); tools.read({}); while (true) {}', {
        tools: [read],
        stopAtCall: true,
        ...reused,
      })

      const next = yield* play(inspect, { tools: [read] })

      expect(stopped).toMatchObject({ end: { _tag: 'Call', id: 1 }, output: 'before' })
      expect(next).toEqual(pristine)
      expect(workers()).toBe(2)
    }),
  ))

test('a reused VM keeps the cell limits, discovery, storage, images and yields of a fresh VM', () =>
  onOneThread(
    Effect.fnUntraced(function* (play, workers) {
      const tools = [read]

      yield* play('1', { tools })

      const failed = yield* play('await tools.read({}).catch(({ message }) => message)', {
        tools,
        result: { _tag: 'Failure', message: 'refused' },
        ...reused,
      })

      const memory = yield* play(
        'try { new ArrayBuffer(40 * 1024 * 1024); "allocated" } catch { "limited" }',
        { tools, ...reused },
      )

      const discovery = yield* play('[api(), api("read"), api({ query: "file" })[0].name]', {
        tools,
        ...reused,
      })

      const storage = yield* play(
        '[load("old"), store("old", undefined), store("new", { a: 1 }), load("old"), load("new")]',
        { tools, snapshot: [['old', '"kept"']], ...reused },
      )

      const display = yield* play(
        `text("first"); yield_control(); text("second"); image("${imageBase64}")`,
        { tools, ...reused },
      )

      const parallel = yield* play(
        `const all = await Promise.allSettled(Array.from({ length: 40 }, () => tools.read({})));
         all.filter(({ status }) => status === "fulfilled").length`,
        { tools },
      )

      const sequential = yield* play(
        `let made = 0;
         let failure;
         while (!failure) await tools.read({}).then(() => made++, (error) => { failure = error });
         [made, failure.message]`,
        { tools, ...reused },
      )

      expect(sequential.end).toEqual({
        _tag: 'Done',
        value: '[256,"Cell nested tool call limit reached."]',
      })

      expect(parallel.end).toEqual({ _tag: 'Done', value: '32' })
      expect(failed.end).toEqual({ _tag: 'Done', value: 'refused' })
      expect(memory.end).toEqual({ _tag: 'Done', value: 'limited' })
      expect(discovery.end).toEqual({ _tag: 'Done', value: '[["read"],"Read one file","read"]' })

      expect(storage.end).toEqual({
        _tag: 'Done',
        value: '["kept",null,null,null,{"a":1}]',
        writes: [
          ['old', null],
          ['new', '{"a":1}'],
        ],
      })

      expect(display).toEqual({
        end: { _tag: 'Done' },
        output: 'first\nsecond',
        yielded: true,
        images: 1,
      })

      expect(workers()).toBe(1)
    }),
  ))
