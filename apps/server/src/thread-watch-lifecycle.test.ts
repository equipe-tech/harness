import { expect, test } from 'bun:test'

import { InputId, ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadLifecycle } from '@harness/contracts/thread-lifecycle'
import type { ThreadDetail, ThreadFrame } from '@harness/contracts/workspace-rpc'
import { Effect, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { runTimed } from './scenario.test-utils.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { makeThreadOutputs } from './thread-outputs.ts'
import { watchThread } from './thread-watch.ts'
import { makeTimelineBases } from './timeline-bases.ts'

const id = ThreadId.make('thread')
const runId = RunId.make('run')

const event: ThreadEvent = {
  _tag: 'InputAccepted',
  inputId: InputId.make('input'),
  runId,
  sequence: 1,
  recordedAt: null,
}

const settings = { model: 'fixture', thinking: 'low', speed: 'standard' }

const base: ThreadDetail = {
  ...settings,
  id,
  project: '/work',
  projectName: 'work',
  title: 'Thread',
  provider: 'Codex',
  status: 'Running',
  lastActivityAt: null,
  runStartedAt: null,
  sequence: 1,
  timeline: [{ _tag: 'Message', sequence: 1, role: 'User', text: 'Start', sentAt: null }],
}

const snoozed: ThreadLifecycle = { state: 'Snoozed', revision: 'later', at: 5 }
const active: ThreadLifecycle = { state: 'Active', revision: 'woken', at: 6 }

const observe = (patches: boolean) =>
  Effect.gen(function* () {
    const changes = makeThreadChanges()
    const outputs = makeThreadOutputs()
    const frames: Array<ThreadFrame> = []
    let lifecycle: ThreadLifecycle | undefined
    let reads = 0

    const reader = {
      readThread: () =>
        Effect.sync(() => {
          reads++

          const detail = { ...base, ...(lifecycle && { lifecycle }) }

          return { detail, events: [event], live: true }
        }),
      revision: () =>
        Effect.sync(() => ({
          ...settings,
          ...(lifecycle && { lifecycle }),
          sequence: 1,
          readSequence: 0,
          branch: null,
          account: null,
          archivedAt: null,
          savedTitle: null,
          projectName: null,
          pinnedAt: null,
          live: true,
          quota: undefined,
        })),
    }

    const change = Effect.fnUntraced(function* (next: ThreadLifecycle) {
      lifecycle = next

      changes.publish(id, 'Interactive')

      yield* TestClock.adjust('1 millis')
    })

    outputs.observe({ _tag: 'EventAppended', threadId: id, event })

    yield* watchThread(reader, { changes, tail: outputs.tail }, id, {
      metadata: true,
      patches: patches ? makeTimelineBases() : undefined,
    }).pipe(
      Stream.runForEach((frame) => Effect.sync(() => frames.push(frame))),
      Effect.forkChild({ startImmediately: true }),
    )

    outputs.observe({
      _tag: 'TextDelta',
      threadId: id,
      runId,
      responseId: ResponseId.make('reply'),
      itemIndex: undefined,
      text: 'Partial',
    })

    yield* change(snoozed)

    yield* change(active)

    return { frames, reads }
  }).pipe(runTimed, Effect.runPromise)

test('a lifecycle change patches the open thread and keeps its streaming text without rereading history', async () => {
  const { frames, reads } = await observe(true)

  expect(reads).toBe(1)

  expect(frames).toMatchObject([
    { _tag: 'Detail', thread: { sequence: 1 } },
    {
      _tag: 'Patch',
      from: 1,
      thread: { id: 'thread', sequence: 1, lifecycle: snoozed, streaming: 'Partial' },
      timeline: [],
    },
    { _tag: 'Patch', from: 1, thread: { lifecycle: active, streaming: 'Partial' }, timeline: [] },
  ])
})

test('a client without patches still receives the full detail after a lifecycle change', async () => {
  const { frames } = await observe(false)

  expect(frames).toMatchObject([
    { _tag: 'Detail', thread: { sequence: 1 } },
    { _tag: 'Detail', thread: { lifecycle: snoozed, timeline: base.timeline } },
    { _tag: 'Detail', thread: { lifecycle: active, timeline: base.timeline } },
  ])
})
