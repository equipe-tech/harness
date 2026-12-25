import { expect, test } from 'bun:test'

import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import { legacyQuestion } from '@harness/contracts/question'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { run, threadProject } from './scenario.test-utils.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { watchThread } from './thread-watch.ts'
import { makeTimelineBases } from './timeline-bases.ts'
import { makeWorkspaceWatch } from './workspace-watch.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

const accepted = (key: string) => ({
  _tag: 'InputAccepted' as const,
  inputId: InputId.make(key),
  runId: RunId.make(key),
})

const failed = (key: string) => ({
  _tag: 'RunEnded' as const,
  runId: RunId.make(key),
  failure: { reason: 'InvalidRequest' as const, message: 'Failed request' },
})

test('a read wake clears only the seen failure flag in the live list and detail', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      yield* Effect.gen(function* () {
        const store = yield* ThreadStore
        const reader = yield* WorkspaceReader
        const changes = makeThreadChanges()

        yield* store.appendBatch(id, [accepted('first'), failed('first')])

        const watch = yield* makeWorkspaceWatch({ readWorkspace: reader.readWorkspace }, changes)
        const list = yield* Stream.toPull(watch)

        const detail = yield* Stream.toPull(
          watchThread(
            { revision: reader.revision, readThread: reader.readThread },
            { changes, tail: () => undefined },
            id,
            { metadata: true, patches: makeTimelineBases() },
          ),
        )

        const before = {
          status: 'Failed',
          unseenFailure: true,
          alert: { kind: 'Failed', sequence: 2 },
        }

        expect(yield* list).toMatchObject([{ threads: [before] }])
        expect(yield* detail).toMatchObject([{ _tag: 'Detail', thread: before }])

        yield* reader.MarkThreadRead({ id, sequence: 2 })

        changes.publish(id, 'Read')

        const after = { ...before, unseenFailure: false }

        expect(yield* list).toMatchObject([{ threads: [after] }])
        expect(yield* detail).toMatchObject([{ _tag: 'Patch', thread: after, timeline: [] }])
      }).pipe(
        Effect.provide(TestClock.layer()),
        Effect.provide(localWorkspace(database, yield* makeThreadAuthority)),
        Effect.provide(ThreadStore.sqlite(database)),
        Effect.provide(threadDatabaseWorkers(database)),
      )
    }),
  ))

test('a capable client gets a failure read without another detail read, then a patch from the same base', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)

      const reader = Context.get(
        yield* Layer.build(localWorkspace(database, yield* makeThreadAuthority)),
        WorkspaceReader,
      )

      const changes = makeThreadChanges()
      let details = 0

      yield* store.appendBatch(id, [accepted('first'), failed('first')])

      const detail = yield* Stream.toPull(
        watchThread(
          {
            revision: reader.revision,
            readThread: (thread) => {
              details += 1

              return reader.readThread(thread)
            },
          },
          { changes, tail: () => undefined },
          id,
          { metadata: true, failureReads: true, patches: makeTimelineBases() },
        ),
      )

      expect(yield* detail).toMatchObject([
        { _tag: 'Detail', thread: { status: 'Failed', unseenFailure: true } },
      ])

      yield* reader.MarkThreadRead({ id, sequence: 2 })

      changes.publish(id, 'Read')

      expect(yield* detail).toEqual([
        { _tag: 'FailureRead', id, sequence: 2, unseenFailure: false },
      ])

      expect(details).toBe(1)

      yield* store.appendBatch(id, [accepted('retry'), failed('retry')])

      changes.publish(id, 'Interactive')

      expect(yield* detail).toMatchObject([
        { _tag: 'Patch', from: 2, thread: { sequence: 4, status: 'Failed', unseenFailure: true } },
      ])

      expect(details).toBe(2)
    }),
  ))

test('a late acknowledgment cannot hide a replacement failure or answer a pending question', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)

      const reader = Context.get(
        yield* Layer.build(localWorkspace(database, yield* makeThreadAuthority)),
        WorkspaceReader,
      )

      yield* store.appendBatch(id, [
        accepted('first'),
        failed('first'),
        accepted('retry'),
        failed('retry'),
      ])

      yield* reader.MarkThreadRead({ id, sequence: 2 })

      const retry = {
        status: 'Failed',
        unseenFailure: true,
        alert: { kind: 'Failed', sequence: 4 },
      }

      expect((yield* reader.readWorkspace()).threads).toMatchObject([retry])
      expect(yield* reader.GetThread({ id })).toMatchObject(retry)

      yield* store.appendBatch(id, [
        accepted('asking'),
        {
          _tag: 'QuestionAsked',
          runId: RunId.make('asking'),
          toolCallId: ToolCallId.make('ask'),
          questions: [legacyQuestion('Choose a branch', [])],
        },
      ])

      yield* reader.MarkThreadRead({ id, sequence: 4 })

      expect((yield* reader.readWorkspace()).threads).toMatchObject([
        { status: 'Waiting', alert: { kind: 'Waiting', sequence: 6 } },
      ])

      expect(yield* reader.GetThread({ id })).toMatchObject({
        status: 'Waiting',
        pendingQuestion: { toolCallId: 'ask' },
      })
    }),
  ))
