import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ThreadId } from '@harness/contracts/ids'
import { Effect, Layer, PubSub, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { harnessRuntimeLayer, RunObservation } from './harness-runtime.ts'
import { makeTimeline } from './timeline.ts'

const project = await mkdtemp(join(tmpdir(), 'harness-runtime-'))

const scenario = async () => {
  await writeFile(join(project, 'marker.txt'), 'marker from the project\n')

  const usage = { input: 11, output: 7, cacheRead: 5, cacheWrite: 3 }

  const provider = scriptedProvider([
    () =>
      Stream.make(
        { _tag: 'TextDelta', itemIndex: 0, text: 'Reading the marker.' },
        { _tag: 'TextDelta', itemIndex: 1, text: 'Looking in the project.' },
        { ...assistantText('Looking in the project.'), itemIndex: 1 },
        { ...assistantText('Reading the marker.'), itemIndex: 0 },
        toolCall('read', 'read-marker', { path: 'marker.txt' }),
        { ...responseEnded('ToolUse'), usage },
      ),
    () => Stream.make(assistantText('Found the marker.'), { ...responseEnded(), usage }),
  ])

  const runtime = harnessRuntimeLayer(join(project, 'threads.sqlite'), project, {
    model: 'stub',
    thinking: 'low',
    speed: 'standard',
    systemPrompt: 'Read the marker.',
    toolMode: 'direct',
  }).pipe(Layer.provide(provider.layer))

  return Effect.runPromise(
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const observation = yield* RunObservation
      const queued = yield* observation.subscribe
      const id = ThreadId.make('read-marker')

      yield* loop.submit(id, 'Read marker.txt', 'Interrupt')

      yield* loop.run(id)

      const output = yield* PubSub.takeAll(queued)

      const events = output.flatMap((entry) =>
        entry._tag === 'EventAppended' ? [entry.event] : [],
      )

      return { output, events, usage: yield* observation.usage }
    }).pipe(Effect.provide(runtime), Effect.scoped),
  )
}

let observed: Awaited<ReturnType<typeof scenario>>

beforeAll(async () => {
  observed = await scenario()
})

afterAll(() => rm(project, { recursive: true, force: true }))

test('runs a work tool in the project and exposes committed events and usage', () => {
  expect(observed.events).toContainEqual(
    expect.objectContaining({
      _tag: 'ToolCallFinished',
      toolCallId: 'read-marker',
      outcome: { _tag: 'Completed', content: 'marker from the project\n' },
    }),
  )

  expect(observed.events.at(-1)?._tag).toBe('RunEnded')

  expect(observed.usage).toEqual({
    responses: 2,
    input: 22,
    output: 14,
    cacheRead: 10,
    cacheWrite: 6,
  })
})

test('prints committed assistant text only when no delta was printed for its response', () => {
  const printed: Array<string> = []

  const write = (text: string) => {
    printed.push(text)
  }

  observed.output.forEach(
    makeTimeline({ text: write, line: write }, () => 0, { streamDeltas: true }),
  )

  expect(printed).toEqual([
    'Input accepted.',
    'Reading the marker.',
    'Looking in the project.',
    'Call read (read-marker): {"path":"marker.txt"}',
    'Result (read-marker) Completed: marker from the project',
    'Found the marker.',
  ])
})
