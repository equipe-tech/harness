import { expect, test } from 'bun:test'

import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect, Fiber, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { makeBoardSettings } from './board-settings.ts'
import { boardTool } from './board-tool.ts'
import { record } from './preview-recorder.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { projectBoardWorker, projectPlan, watchBoard } from './thread-board.ts'
import { makeThreadChanges } from './thread-changes.ts'

const id = ThreadId.make('worker')
const plan = (title: string) => ({ title, lanes: [{ title: 'Fix API' }] })

test('the board keeps the last accepted plan when a later call fails', () => {
  const { events } = record('plan', 0)
    .input('Split the work.')
    .cell()
    .nested('board', plan('First'))
    .nested('board', plan('Second'))
    .nested('board', plan('Refused'), { _tag: 'Failed', message: 'Refused' })
    .endCell()

  expect(projectPlan(events)?.title).toBe('Second')
})

test.each([
  ['TOKEN=hunter2 bun test ./src/billing', 'Test'],
  ['bun run typecheck', 'Check'],
  ['git -C /work/shop push origin main', 'Push'],
  ['git add src/api', undefined],
  ['cat src/invoice.test.ts', undefined],
  ['rg -n build src', undefined],
])('names the intent of a command and never sends its text: %s', (cmd, intent) => {
  const { events } = record('command', 0).input('Go.').cell().nested('exec_command', { cmd })
  const { step } = projectBoardWorker(id, 'Running', events)

  expect(step).toMatchObject({ kind: 'Command', target: '' })
  expect<string | undefined>(step?.intent).toBe(intent)
})

test('counts only applied edits and shows the report of finished work instead of a step', () => {
  const patch = [
    '*** Begin Patch',
    '*** Update File: src/api.ts',
    '@@',
    '-old',
    '+new',
    '+more',
    '*** End Patch',
  ].join('\n')

  const { events } = record('edit', 0)
    .input('Fix it.')
    .cell()
    .nested('apply_patch', patch)
    .nested('apply_patch', patch, { _tag: 'Failed', message: 'No match' })
    .endCell()
    .finish()
    .say('\nThe API rounds once.\n\nDetails follow.')
    .end()

  expect(projectBoardWorker(id, 'Done', events)).toEqual({
    id,
    files: 1,
    added: 2,
    removed: 1,
    report: 'The API rounds once.',
  })
})

const context = {
  threadId: id,
  runId: RunId.make('run'),
  toolCallId: ToolCallId.make('board'),
  workingDirectory: '/work/shop',
}

const refusal = (lanes: ReadonlyArray<{ title: string; after?: ReadonlyArray<string> }>) =>
  boardTool.prepare({ title: 'Work', lanes: lanes.map((lane) => ({ ...lane })) }).pipe(
    Effect.flatMap((call) => call.run(context)),
    Effect.flip,
    Effect.map(({ message }) => message),
    Effect.runPromise,
  )

test('refuses a plan whose lanes repeat a title or wait for a lane that is not earlier', async () => {
  expect(await refusal([{ title: 'Fix' }, { title: 'fix' }])).toContain('Two lanes')

  expect(await refusal([{ title: 'Fix', after: ['Release'] }, { title: 'Release' }])).toContain(
    'not an earlier lane',
  )
})

test('follows a worker event recorded in the same millisecond as the previous one', () =>
  Effect.gen(function* () {
    const coordinator = ThreadId.make('coordinator')
    const recorder = record('live', 5).input('Go.').cell()
    const changes = makeThreadChanges()

    const summary = (thread: ThreadId, events: ReadonlyArray<ThreadEvent>): ThreadSummary => ({
      id: thread,
      project: '/work/shop',
      projectName: 'Shop',
      title: thread,
      provider: 'Codex',
      status: 'Running',
      lastActivityAt: 5,
      lifecycleSequence: events.length,
      ...(thread === id && { coordinator }),
    })

    const reader = {
      readWorkspace: () =>
        Effect.sync(() => ({
          preview: false,
          threads: [summary(coordinator, []), summary(id, recorder.events)],
        })),
      readThread: (thread: ThreadId) =>
        Effect.sync(() => ({
          events: thread === id ? [...recorder.events] : [],
        })),
    }

    const frames = yield* Queue.unbounded<string | undefined>()

    const watch = yield* watchBoard(reader, changes, coordinator).pipe(
      Stream.runForEach(({ workers }) => Queue.offer(frames, workers[0]?.step?.kind)),
      Effect.forkChild,
    )

    expect(yield* Queue.take(frames)).toBeUndefined()

    recorder.nested('read', { path: 'src/api.ts' })

    changes.publish(id, 'Interactive')

    yield* TestClock.adjust('2 seconds')

    expect(yield* Queue.take(frames)).toBe('Read')

    yield* Fiber.interrupt(watch)
  }).pipe(
    Effect.scoped,
    Effect.provide(TestClock.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))

test('the board starts off, and turning it on survives a restart', () =>
  run(
    Effect.gen(function* () {
      const { database } = yield* threadProject
      const first = yield* makeBoardSettings(database)

      expect(first.enabled()).toBe(false)

      yield* first.service.set(true)

      expect(first.enabled()).toBe(true)

      expect((yield* makeBoardSettings(database)).enabled()).toBe(true)
    }),
  ))
