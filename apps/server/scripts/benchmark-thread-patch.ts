import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { diffTimeline, patchTimeline } from '@harness/contracts/timeline-patch'
import { ThreadFrame } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Console, Effect, Equal, Schema } from 'effect'

import { makeTimelineProjection } from '../src/timeline-projection.ts'
import { projectWork } from '../src/timeline.ts'
import { distribution, round } from './thread-history-measures.ts'

const encode = Schema.encodeUnknownSync(Schema.fromJsonString(ThreadFrame))
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(ThreadFrame))
const measuredEvents = 240
const warmups = 2
const rounds = 6

const minimum = { bytes: 20, server: 2, client: 5 }

const step = (runId: RunId, turn: number, index: number): ReadonlyArray<ThreadEventData> => {
  const toolCallId = ToolCallId.make(`call-${turn}-${index}`)

  return [
    {
      _tag: 'ItemCompleted',
      runId,
      responseId: ResponseId.make(`response-${turn}-${index}`),
      item: {
        _tag: 'ToolCall',
        toolCallId,
        name: 'read',
        arguments: { path: `src/module-${turn}/file-${index}.ts` },
      },
    },
    { _tag: 'ToolCallStarted', runId, toolCallId },
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId,
      outcome: { _tag: 'Completed', content: 'x'.repeat(512) },
    },
  ]
}

const turnEvents = (turn: number, steps: number): ReadonlyArray<ThreadEventData> => {
  const runId = RunId.make(`run-${turn}`)
  const inputId = InputId.make(`input-${turn}`)
  const responseId = ResponseId.make(`answer-${turn}`)

  return [
    {
      _tag: 'InputQueued',
      inputId,
      text: `Request ${turn}`,
      delivery: 'Interrupt',
      attachments: [],
      mentions: [],
    },
    { _tag: 'InputAccepted', inputId, runId },
    ...Array.from({ length: steps }, (_, index) => step(runId, turn, index)).flat(),
    {
      _tag: 'ItemCompleted',
      runId,
      responseId,
      item: { _tag: 'AssistantText', text: 'Answer. '.repeat(100) },
    },
    { _tag: 'RunEnded', runId },
  ]
}

const makeHistory = (turns: number, steps: number) =>
  Array.from({ length: turns }, (_, turn) => turnEvents(turn, steps))
    .flat()
    .map((event, index): ThreadEvent => ({
      ...event,
      sequence: index + 1,
      recordedAt: index * 100,
    }))

const summary: Omit<ThreadDetail, 'timeline' | 'sequence'> = {
  id: ThreadId.make('benchmark'),
  project: '/work',
  projectName: 'work',
  title: 'Benchmark',
  provider: 'Codex',
  status: 'Running',
  lastActivityAt: null,
  model: 'fixture',
  thinking: 'low',
  speed: 'standard',
  runStartedAt: null,
}

const replay = (history: ReadonlyArray<ThreadEvent>, side: 'detail' | 'patch') => {
  const project = side === 'patch' ? makeTimelineProjection() : projectWork
  const start = history.length - measuredEvents
  let sent = project(history.slice(0, start)).timeline
  let shown = sent
  let bytes = 0
  let serverUs = 0
  let clientUs = 0

  for (let end = start + 1; end <= history.length; end++) {
    const events = history.slice(0, end)
    const started = performance.now()
    const { timeline, ...work } = project(events)
    const thread = { ...summary, ...work, sequence: end }

    const wire = encode(
      side === 'patch'
        ? { _tag: 'Patch', from: end - 1, thread, timeline: diffTimeline(sent, timeline) }
        : { _tag: 'Detail', thread: { ...thread, timeline } },
    )

    const received = performance.now()
    const frame = decode(wire)

    if (frame._tag === 'Patch') {
      const patched = patchTimeline(shown, frame.timeline)

      if (patched === undefined) {
        throw new Error(`Refused patch at event ${end}`)
      }

      shown = patched
    } else if (frame._tag === 'Detail') {
      shown = frame.thread.timeline
    }

    const applied = performance.now()

    if (!Equal.equals(shown, projectWork(events).timeline)) {
      throw new Error(`Unexpected ${side} timeline at event ${end}`)
    }

    sent = timeline

    bytes += Buffer.byteLength(wire)

    serverUs += (received - started) * 1000

    clientUs += (applied - received) * 1000
  }

  return { bytes, serverUs, clientUs }
}

const measure = ({ turns, steps }: { readonly turns: number; readonly steps: number }) => {
  const history = makeHistory(turns, steps)
  const sides = ['detail', 'patch'] as const

  const samples: Record<(typeof sides)[number], Array<ReturnType<typeof replay>>> = {
    detail: [],
    patch: [],
  }

  for (let index = 0; index < warmups + rounds; index++) {
    for (const side of index % 2 === 0 ? sides : sides.toReversed()) {
      const sample = replay(history, side)

      if (index >= warmups) {
        samples[side].push(sample)
      }
    }
  }

  const compare = (key: 'bytes' | 'serverUs' | 'clientUs') => {
    const detail = distribution(samples.detail.map((sample) => sample[key] / measuredEvents))
    const patch = distribution(samples.patch.map((sample) => sample[key] / measuredEvents))

    return { detail: detail.p50, patch: patch.p50, ratio: round(detail.p50 / patch.p50) }
  }

  return {
    turns,
    steps,
    events: history.length,
    bytesPerFrame: compare('bytes'),
    serverUsPerFrame: compare('serverUs'),
    clientUsPerFrame: compare('clientUs'),
  }
}

const program = Effect.gen(function* () {
  yield* Console.log(JSON.stringify(measure({ turns: 10, steps: 10 })))

  const long = measure({ turns: 200, steps: 20 })

  yield* Console.log(JSON.stringify(long))

  if (
    long.bytesPerFrame.ratio < minimum.bytes ||
    long.serverUsPerFrame.ratio < minimum.server ||
    long.clientUsPerFrame.ratio < minimum.client
  ) {
    return yield* Effect.die(
      new Error(`The long thread missed the minimum gain ${JSON.stringify(minimum)}`),
    )
  }
})

await Effect.runPromise(program)
