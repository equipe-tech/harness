import { expect, test } from 'bun:test'

import { savedWaits, savedWatches } from '@harness/agent-loop/background-waits'
import { ObjectiveId } from '@harness/contracts/board'
import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { queued } from './agent-delivery.fixture.ts'
import { completionBatch } from './completion-batch.ts'
import { parkedResumption } from './parked-resumption.ts'
import { run, startedInput } from './scenario.test-utils.ts'
import { directedBoard } from './team-board.fixture.ts'
import { ended, startedTests } from './thread-requests.events.fixture.ts'

const runId = RunId.make('invited')
const inputId = InputId.make('invitation:takeover')

const answer = {
  _tag: 'QuestionAnswered',
  runId,
  inputId: InputId.make('answer'),
  toolCallId: ToolCallId.make('question'),
  text: 'Reply',
} as const

const takeover = Effect.fnUntraced(function* (mode: string) {
  const { store, source, target, sql } = yield* directedBoard

  const origin = {
    thread: source,
    request: inputId,
    kind: 'Request',
    invitation: ObjectiveId.make('shared'),
  } as const

  yield* store.appendBatch(target, [
    { ...queued, inputId, origin },
    { _tag: 'InputAccepted', inputId, runId },
    startedTests(runId, 5, 'Team'),
  ])

  const watch = (id: number) =>
    savedWatches(sql).save({
      threadId: target,
      id,
      runId,
      name: 'Watch ' + id,
      watch: {
        startedAt: 1,
        deadline: 60,
        target: { kind: 'check', command: 'true', interval: 10 },
        outcome: { result: 'met', output: '', finishedAt: 10 },
      },
    })

  yield* watch(6)

  yield* store.appendBatch(
    target,
    mode === 'answer' ? [answer] : startedInput(InputId.make('private'), runId),
  )

  yield* store.append(target, startedTests(runId, 7, 'Private'))

  yield* watch(8)

  const parked = parkedResumption(yield* store.read(target), true)

  yield* store.append(target, ended(runId))

  const events = yield* store.read(target)
  const waits = yield* savedWaits(sql, 'Delivery').read(target)

  const report = (first: number) =>
    completionBatch({
      id: target,
      events,
      commands: { pending: () => false, list: () => [] },
      exits: new Map(),
      waits: waits.toSorted((a, b) => Number(b.id === first) - Number(a.id === first)),
      resumable: true,
      continues: true,
    })

  return { report, parked, origin }
})

test.each(['answer', 'steer'])(
  'a user %s keeps earlier watches with the team and later work private',
  (mode) =>
    run(
      Effect.gen(function* () {
        const { report, parked, origin } = yield* takeover(mode)
        const before = report(5)
        const after = report(7)
        const result = after.batch.at(-1)

        expect(before.batch.at(-1)).toMatchObject({ origin, background: [{ id: 5 }, { id: 6 }] })
        expect(result).not.toHaveProperty('origin')
        expect(result).not.toHaveProperty('mayCoordinate')
        expect(result).toMatchObject({ mayNotify: true, background: [{ id: 7 }, { id: 8 }] })
        expect(parked).not.toHaveProperty('peer')
        expect(after.held).toBe(true)
      }),
    ),
)
