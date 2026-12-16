import { expect, test } from 'bun:test'

import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { InputId, RunId } from '@harness/contracts/ids'
import { withThreadLock } from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, Stream } from 'effect'

import { assistantText, hold } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { setup } from './attachments.fixture.ts'
import { run } from './scenario.test-utils.ts'

const inputId = InputId.make('correction')
const text = 'Only review @app.ts'
const mentions = [{ start: 12, end: 19, target: { _tag: 'File', path: 'app.ts' } }] as const

test('concurrent deliveries interrupt one live response once, retaining committed output and the run', async () => {
  const requests: Array<ModelRequest> = []

  const result = await run(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const continued = yield* Deferred.make<void>()

      const { id, rpc, store } = yield* setup((request) => {
        requests.push(request)

        return requests.length === 1
          ? Stream.make(assistantText('Checking the changes.'), {
              _tag: 'TextDelta' as const,
              text: 'Discard this fragment',
            }).pipe(Stream.concat(hold(started)))
          : hold(continued)
      })

      yield* rpc.SubmitThreadInput({ id, inputId: InputId.make('initial'), text: 'Review.' })

      yield* Deferred.await(started)

      const initial = yield* rpc.GetThread({ id })

      if (!initial.runId) {
        return yield* Effect.die('Expected an active run.')
      }

      const request = { id, inputId, runId: initial.runId, text, mentions }
      const other = RunId.make('another-run')
      const stale = yield* Effect.flip(rpc.SteerThreadRun({ ...request, runId: other }))
      const send = rpc.SteerThreadRun(request)
      const receipts = yield* Effect.all([send, send], { concurrency: 'unbounded' })

      yield* Deferred.await(continued)

      const detail = yield* rpc.GetThread({ id })
      const changed = yield* Effect.flip(rpc.SteerThreadRun({ ...request, mentions: [] }))
      const retargeted = yield* Effect.flip(rpc.SteerThreadRun({ ...request, runId: other }))
      const regular = yield* Effect.flip(rpc.SubmitThreadInput({ id, inputId, text, mentions }))

      yield* rpc.CancelThreadRun({ id, runId: initial.runId })

      const repeated = yield* send

      const late = yield* Effect.flip(
        rpc.SteerThreadRun({ ...request, inputId: InputId.make('too-late') }),
      )

      return {
        receipts,
        repeated,
        stale,
        late,
        changed,
        retargeted,
        regular,
        detail,
        history: yield* store.read(id),
      }
    }),
  )

  expect(result.receipts).toEqual([inputId, inputId])
  expect(result.repeated).toBe(inputId)

  expect([result.stale, result.late]).toMatchObject([
    { reason: 'RunChanged' },
    { reason: 'RunChanged' },
  ])

  for (const failure of [result.changed, result.retargeted, result.regular]) {
    expect(failure).toMatchObject({ reason: 'InvalidInput' })
  }

  expect(requests).toHaveLength(2)
  expect(requests[1]?.runId).toBe(requests[0]?.runId)

  expect(requests[1]?.messages).toMatchObject([
    { _tag: 'UserMessage', text: 'Review.' },
    { _tag: 'ModelResponse', items: [{ _tag: 'AssistantText', text: 'Checking the changes.' }] },
    { _tag: 'UserMessage', text, mentions },
  ])

  expect(result.detail.runId).toBe(requests[0]?.runId)
  expect(result.detail.streaming ?? '').toBe('')

  expect(
    result.history.filter((event) => 'inputId' in event && event.inputId !== 'initial'),
  ).toMatchObject([
    { _tag: 'InputQueued', delivery: 'Interrupt', steerRunId: requests[0]?.runId, inputId },
    { _tag: 'InputAccepted', runId: requests[0]?.runId, inputId },
  ])
})

test('a targeted correction never bypasses the external lock, answers a question or starts work', async () => {
  const results = await run(
    Effect.gen(function* () {
      const { database, id, waiting, waitingRun, rpc, store } = yield* setup()
      const request = { id: waiting, inputId, runId: waitingRun, text }
      const before = yield* store.read(waiting)

      const blocked = yield* withThreadLock(
        database,
        waiting,
        Effect.flip(rpc.SteerThreadRun(request)),
      )

      const question = yield* Effect.flip(rpc.SteerThreadRun(request))
      const inactive = yield* Effect.flip(rpc.SteerThreadRun({ ...request, id }))

      return {
        before,
        blocked,
        question,
        inactive,
        after: yield* store.read(waiting),
        idle: yield* store.read(id),
      }
    }),
  )

  expect(results.blocked).toMatchObject({ reason: 'Busy' })
  expect(results.question).toMatchObject({ reason: 'RunChanged' })
  expect(results.inactive).toMatchObject({ reason: 'RunChanged' })
  expect(results.after).toEqual(results.before)
  expect(results.idle).toEqual([])
})
