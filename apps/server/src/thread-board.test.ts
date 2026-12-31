import { Database } from 'bun:sqlite'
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
  ['git -c user.name="A B" -C "/work/my shop" push', 'Push'],
  ['git --git-dir="/work/my repo/.git" push', 'Push'],
  ["git --work-tree '/work/my shop' --no-pager commit", 'Commit'],
  [String.raw`git -C /work/my\ shop push`, 'Push'],
  ['git commit -m "Fix push retry"', 'Commit'],
  ['git commit -am "Fix" && git push', 'Push'],
  ['git -C push status', undefined],
  ['git --git-dir push status', undefined],
  ['git stash push', undefined],
  ['git log --grep commit', undefined],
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

test('a new run shows no step until it calls a tool of its own', () => {
  const recorder = record('again', 0)
    .input('Fix it.')
    .cell()
    .nested('read', { path: 'src/api.ts' })
    .endCell()
    .end()
    .input('Now the tests.')

  expect(projectBoardWorker(id, 'Running', recorder.events).step).toBeUndefined()

  const { events } = recorder.cell().nested('exec_command', { cmd: 'bun test' })

  expect(projectBoardWorker(id, 'Running', events).step).toMatchObject({ intent: 'Test' })
})

test('follows only the coordinator and its workers, including one delegated later', () =>
  Effect.gen(function* () {
    const coordinator = ThreadId.make('coordinator')
    const late = ThreadId.make('late')
    const work = record('live', 5).input('Go.').cell()
    const more = record('more', 5).input('Go.').cell()
    const main = record('main', 5).input('Split it.').delegate('Fix the API.', id)
    const listed = [id]
    const changes = makeThreadChanges()
    let reads = 0

    const histories = new Map<ThreadId, { readonly events: ReadonlyArray<ThreadEvent> }>([
      [coordinator, main],
      [id, work],
      [late, more],
    ])

    const events = (thread: ThreadId) => histories.get(thread)?.events ?? []

    const summary = (thread: ThreadId): ThreadSummary => ({
      id: thread,
      project: '/work/shop',
      projectName: 'Shop',
      title: thread,
      provider: 'Codex',
      status: 'Running',
      lastActivityAt: 5,
      lifecycleSequence: events(thread).length,
      ...(thread !== coordinator && { coordinator }),
    })

    const reader = {
      readWorkspace: () =>
        Effect.sync(() => {
          reads++

          return { preview: false, threads: [coordinator, ...listed].map(summary) }
        }),
      readHistory: (thread: ThreadId) => Effect.sync(() => [...events(thread)]),
    }

    const frames = yield* Queue.unbounded<ReadonlyArray<string | undefined>>()

    const watch = yield* watchBoard(reader, changes, coordinator).pipe(
      Stream.runForEach(({ workers }) =>
        Queue.offer(
          frames,
          workers.map(({ step }) => step?.kind),
        ),
      ),
      Effect.forkChild,
    )

    const wait = TestClock.adjust('2 seconds')

    expect(yield* Queue.take(frames)).toEqual([undefined])

    yield* wait

    work.nested('read', { path: 'src/api.ts' })

    changes.publish(id, 'Interactive')

    yield* wait

    expect(yield* Queue.take(frames)).toEqual(['Read'])

    const settled = reads

    changes.publish(ThreadId.make('unrelated'), 'Interactive')

    yield* wait

    expect(reads).toBe(settled)

    main.delegate('Write the docs.', late)

    listed.push(late)

    changes.publish(coordinator, 'Interactive')

    yield* wait

    expect(yield* Queue.take(frames)).toEqual(['Read', undefined])

    yield* wait

    more.nested('search', { pattern: 'round' })

    changes.publish(late, 'Interactive')

    yield* wait

    expect(yield* Queue.take(frames)).toEqual(['Read', 'Search'])

    yield* Fiber.interrupt(watch)
  }).pipe(
    Effect.scoped,
    Effect.provide(TestClock.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))

test('a board setting that could not be read at startup is read again instead of staying off', () =>
  run(
    Effect.gen(function* () {
      const { database } = yield* threadProject

      yield* (yield* makeBoardSettings(database)).service.set(true)

      const rename = (from: string, to: string) => {
        using db = new Database(database)

        db.run(`ALTER TABLE ${from} RENAME TO ${to}`)
      }

      rename('workspace_settings', 'hidden_settings')

      const { enabled, service } = yield* makeBoardSettings(database)

      expect(enabled()).toBe(false)
      expect(yield* Effect.flip(service.get)).toMatchObject({ reason: 'Unavailable' })

      rename('hidden_settings', 'workspace_settings')

      expect(yield* service.get).toBe(true)
      expect(enabled()).toBe(true)
    }),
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
