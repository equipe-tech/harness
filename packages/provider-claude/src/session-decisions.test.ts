import { beforeAll, expect, test } from 'bun:test'
import { mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import type { ModelProvider, ModelRequest, ProviderEvent } from '@harness/agent-loop/model-provider'
import { Effect, Layer, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

import { assistant, readEvents, request, stubLayer, user } from './provider-claude.fixture.ts'

const decodeFrame = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.String,
      message: Schema.optionalKey(Schema.Struct({ content: Schema.Array(Schema.Unknown) })),
    }),
  ),
)

const decodeText = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String }))

const captureInput = (sessions: Array<Array<Uint8Array>>) =>
  Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.map(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
      ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command) || !Stream.isStream(command.options.stdin)) {
          return spawner.spawn(command)
        }

        const chunks: Array<Uint8Array> = []

        sessions.push(chunks)

        const stdin = command.options.stdin.pipe(
          Stream.tap((chunk) =>
            Effect.sync(() => {
              chunks.push(chunk)
            }),
          ),
        )

        return spawner.spawn(
          ChildProcess.make(command.command, command.args, { ...command.options, stdin }),
        )
      }),
    ),
  ).pipe(Layer.provideMerge(BunServices.layer))

const reply = (request: ModelRequest, events: ReadonlyArray<ProviderEvent>) =>
  assistant(
    request,
    events.flatMap((event) => (event._tag === 'ItemClosed' ? [event.item] : [])),
  )

const snapshot = (text: string) => ({ _tag: 'RunNote', text, memory: true }) as const

const decisions = Effect.gen(function* () {
  const standing = snapshot('D1: Use birch.\nD2: Label in metric.')
  const replaced = snapshot('D3: Use maple.\nD2: Label in metric.')
  const afterRetirement = snapshot('D2: Label in metric.')
  const start = user('Choose a finish.')
  const first = request([standing, start])
  const firstAnswer = reply(first, yield* readEvents(first))
  const follow = user('Check the grain.')
  const second = request([...first.messages, firstAnswer, follow])
  const secondAnswer = reply(second, yield* readEvents(second))
  const previous = [start, firstAnswer, follow, secondAnswer]
  const replace = user('Proceed with the current material.')
  const third = request([replaced, ...previous, replace])
  const thirdAnswer = reply(third, yield* readEvents(third))

  yield* readEvents(
    request([
      afterRetirement,
      ...previous,
      replace,
      thirdAnswer,
      user('Recheck the open choices.'),
    ]),
  )
})

const decision = (number: number, text: string) => ({
  number,
  line: JSON.stringify({ scope: 'project', kind: 'Decision', topic: `D${number}`, text }),
})

const birch = decision(1, 'Use birch.')
const metric = decision(2, 'Label in metric.')
const maple = decision(3, 'Use maple.')

const workerTurn = Effect.fnUntraced(function* (
  history: ModelRequest['messages'],
  input: string,
  records: NonNullable<NonNullable<ModelRequest['workerDecisions']>['records']>,
) {
  const next = [...history, user(input)]

  const note = snapshot(
    ['Approved project decisions.', ...records.map(({ line }) => line)].join('\n'),
  )

  const turn = request([note, ...next], { workerDecisions: { scope: 'worker-consent', records } })

  return [...next, reply(turn, yield* readEvents(turn))]
})

const workerDecisions = Effect.gen(function* () {
  const first = yield* workerTurn([], 'Choose a finish.', [birch, metric])
  const follow = yield* workerTurn(first, 'Check the grain.', [birch, metric])
  const replaced = yield* workerTurn(follow, 'Proceed with the current material.', [maple, metric])
  const retired = yield* workerTurn(replaced, 'Recheck the open choices.', [metric])
  const edited = [user('Choose a finish for the trim.'), ...retired.slice(1)]
  const rebuilt = yield* workerTurn(edited, 'Use the corrected history.', [metric])

  yield* readEvents(request([...rebuilt, user('Continue without access.')]))
})

const cliInput = async <E>(script: string, scenario: Effect.Effect<unknown, E, ModelProvider>) => {
  const sessions: Array<Array<Uint8Array>> = []

  await Effect.runPromise(
    scenario.pipe(
      Effect.provide(stubLayer({ args: [script] }, captureInput(sessions))),
      Effect.timeout('30 seconds'),
    ),
  )

  const decoder = new TextDecoder()

  return sessions.map((chunks) =>
    decoder
      .decode(Bun.concatArrayBuffers(chunks))
      .trimEnd()
      .split('\n')
      .map((line) => decodeFrame(line))
      .filter(({ type }) => type === 'user')
      .map(({ message }) => (message?.content ?? []).map((block) => decodeText(block).text)),
  )
}

let received: Awaited<ReturnType<typeof cliInput>>
let workerReceived: Awaited<ReturnType<typeof cliInput>>

beforeAll(async () => {
  await using temporary = await mkdtempDisposable(join(tmpdir(), 'harness-claude-decisions-'))

  await Bun.build({
    entrypoints: [join(import.meta.dir, 'claude-stub.fixture.ts')],
    target: 'bun',
    naming: 'cli.js',
    outdir: temporary.path,
  })

  const script = join(temporary.path, 'cli.js')

  const [ordinary, worker] = await Promise.all([
    cliInput(script, decisions),
    cliInput(script, workerDecisions),
  ])

  received = ordinary

  workerReceived = worker
}, 40_000)

test('sends one current decision snapshot at launch and only new input on the same session', () => {
  expect(received[0]).toEqual([
    ['RUN NOTE: D1: Use birch.\nD2: Label in metric.', 'Choose a finish.'],
    ['Check the grain.'],
  ])
})

test('rebuilds for replacement and retirement with only the current snapshot', () => {
  expect(received.slice(1)).toEqual([
    [
      ['RUN NOTE: D3: Use maple.\nD2: Label in metric.', 'Choose a finish.'],
      ['Check the grain.'],
      ['Proceed with the current material.'],
    ],
    [
      ['RUN NOTE: D2: Label in metric.', 'Choose a finish.'],
      ['Check the grain.'],
      ['Proceed with the current material.'],
      ['Recheck the open choices.'],
    ],
  ])
})

test('sends only changed and retired decisions to the recognized ready worker session', () => {
  expect(workerReceived[0]?.slice(0, 2)).toEqual([
    [`RUN NOTE: Approved project decisions.\n${birch.line}\n${metric.line}`, 'Choose a finish.'],
    ['Check the grain.'],
  ])

  const updates = workerReceived[0]?.slice(2)

  expect(updates?.map(([note, input]) => [note?.split('\n').slice(1), input])).toEqual([
    [['Retired project decisions: D1.', maple.line], 'Proceed with the current material.'],
    [['Retired project decisions: D3.'], 'Recheck the open choices.'],
  ])

  expect(updates?.[0]?.[0]).toStartWith('RUN NOTE: ')
  expect(updates?.[0]?.[0]).toContain('replace earlier guidance')
  expect(updates?.[0]?.[0]).toContain('never grant permission to act')
})

test('rebuilds a worker whose history diverged and removes the snapshot on revocation', () => {
  expect(workerReceived.slice(1)).toEqual([
    [
      [`RUN NOTE: Approved project decisions.\n${metric.line}`, 'Choose a finish for the trim.'],
      ['Check the grain.'],
      ['Proceed with the current material.'],
      ['Recheck the open choices.'],
      ['Use the corrected history.'],
    ],
    [
      ['Choose a finish for the trim.'],
      ['Check the grain.'],
      ['Proceed with the current material.'],
      ['Recheck the open choices.'],
      ['Use the corrected history.'],
      ['Continue without access.'],
    ],
  ])
})
