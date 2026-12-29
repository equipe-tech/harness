import { expect, test } from 'bun:test'

import { InputId } from '@harness/contracts/ids'
import type { CreateThread, ThreadFrame } from '@harness/contracts/workspace-rpc'
import { Effect, Queue, Stream } from 'effect'

import { runTimed } from './scenario.test-utils.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { threadDetail, threadRevision } from './thread-detail.fixture.ts'
import { watchThread } from './thread-watch.ts'

const { id } = threadDetail

const request: CreateThread = {
  inputId: InputId.make('input'),
  text: 'Fix login',
  project: '/work',
  checkout: { _tag: 'NewWorktree', base: 'main' },
  model: 'fixture',
  thinking: 'low',
  speed: 'standard',
}

const reported = (frame: ThreadFrame) =>
  frame._tag === 'Detail' && [
    frame.thread.sequence,
    frame.thread.startup?.revision,
    frame.thread.startup?.progress?.steps.map(({ step }) => step),
  ]

test('entering a setup step reaches an open watch without a saved change or a timed check', () =>
  Effect.gen(function* () {
    const changes = makeThreadChanges()
    const frames = yield* Queue.unbounded<ThreadFrame>()
    const startup = { request, revision: 0 }

    const reader = {
      revision: () =>
        Effect.succeed({ ...threadRevision, start: { ...startup, startedAt: 0, group: null } }),
      readThread: () =>
        Effect.succeed({
          detail: { ...threadDetail, starting: true as const, startup },
          events: [],
          live: false,
        }),
    }

    yield* changes.startup.begin(id, request)

    yield* watchThread(reader, { changes, tail: () => undefined }, id).pipe(
      Stream.runForEach((frame) => Queue.offer(frames, frame)),
      Effect.forkChild({ startImmediately: true }),
    )

    expect(reported(yield* Queue.take(frames))).toEqual([0, 0, ['Project']])

    yield* changes.startup.enter(id, 'Checkout')

    expect(reported(yield* Queue.take(frames))).toEqual([0, 0, ['Project', 'Checkout']])
  }).pipe(runTimed, Effect.runPromise))
