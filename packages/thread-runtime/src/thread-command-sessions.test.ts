import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import type { ModelProvider, ModelRequest } from '@harness/agent-loop/model-provider'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ObjectiveId } from '@harness/contracts/board'
import { NoticeId, ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { CommandSessions } from '@harness/tools/command-sessions'
import { Deferred, Effect, Fiber, Layer, Stream } from 'effect'
import { Statement } from 'effect/sql'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
  toolCall,
} from '../../agent-loop/src/agent-loop.fixture.ts'
import { RunObserver } from './run-observation.ts'
import { harnessRuntimeLayer, workToolServices } from './thread-runtime.ts'

const project = await mkdtemp(join(tmpdir(), 'harness-command-sessions-'))

const startCommand = () =>
  Stream.make(
    toolCall('exec', 'start-command', {
      code: '// @exec: {"yield_time_ms":30000}\ntext((await tools.exec_command({ shell: "/bin/sh", login: false, stream_stdin: true, cmd: "read text", yield_time_ms: 250 })).session_id)',
    }),
    responseEnded('ToolUse'),
  )

const reply = (text: string) => () => Stream.make(assistantText(text), responseEnded())

const openedSession = (events: ReadonlyArray<ThreadEvent>) => {
  const opened = events.find((event) => event._tag === 'CommandSessionOpened')

  if (opened?._tag !== 'CommandSessionOpened') {
    throw new Error('Expected an opened command session')
  }

  return opened.sessionId
}

const sessionNotes = (request: ModelRequest) =>
  request.messages.flatMap((message) =>
    message._tag === 'RunNote' && message.text.includes('command session') ? [message.text] : [],
  )

const closures = (events: ReadonlyArray<ThreadEvent>) =>
  events.flatMap((event) =>
    event._tag === 'CommandSessionClosed'
      ? [{ sessionId: event.sessionId, reason: event.reason }]
      : [],
  )

const inProcess = (
  database: string,
  provider: Layer.Layer<ModelProvider>,
  commands = CommandSessions.layer,
) =>
  harnessRuntimeLayer(database, project, {
    model: 'stub',
    thinking: 'low',
    speed: 'standard',
    systemPrompt: 'Run commands.',
  }).pipe(Layer.provide([provider, workToolServices(database, commands), RunObserver.silent]))

const runInput = (id: ThreadId, text: string) =>
  Effect.gen(function* () {
    const loop = yield* AgentLoop
    const store = yield* ThreadStore

    yield* loop.submit(id, text, 'Interrupt')

    yield* loop.run(id)

    return yield* store.read(id)
  })

const resumeAfterRestart = () => {
  const database = join(project, 'restart.sqlite')
  const id = ThreadId.make('restart')
  const first = scriptedProvider([startCommand, reply('Started the command.')])
  const second = scriptedProvider([reply('Noted.')])

  return Effect.runPromise(
    Effect.gen(function* () {
      const started = yield* runInput(id, 'Start the command.').pipe(
        Effect.provide(inProcess(database, first.layer)),
        Effect.scoped,
      )

      const resumed = yield* runInput(id, 'Continue.').pipe(
        Effect.provide(inProcess(database, second.layer)),
        Effect.scoped,
      )

      return {
        sessionId: openedSession(started),
        closedBeforeRestart: closures(started),
        closedAfterRestart: closures(resumed),
        notes: sessionNotes(second.requestAt(0)),
        order: resumed
          .filter(({ _tag }) => _tag === 'CommandSessionClosed' || _tag === 'InputAccepted')
          .map(({ _tag }) => _tag),
      }
    }).pipe(Effect.timeout('30 seconds')),
  )
}

const collectBeforeRestart = () => {
  const database = join(project, 'collected.sqlite')
  const id = ThreadId.make('collected')
  let sessionId = Number.NaN
  let heldReads = 0

  const first = scriptedProvider([
    startCommand,
    reply('Started the command.'),
    () =>
      Stream.make(
        toolCall('exec', 'finish-command', {
          code: `// @exec: {"yield_time_ms":30000}
text((await tools.write_stdin({ session_id: ${sessionId}, chars: "done\\n", yield_time_ms: 5000 })).exit_code)`,
        }),
        responseEnded('ToolUse'),
      ),
    reply('Collected the command.'),
  ])

  const second = scriptedProvider([reply('Noted.')])

  return Effect.runPromise(
    Effect.gen(function* () {
      const collected = yield* Effect.gen(function* () {
        sessionId = openedSession(yield* runInput(id, 'Start the command.'))

        const loop = yield* AgentLoop

        yield* loop.run(id).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) =>
            Effect.sync(() => {
              if (statement.compile()[0].includes('FROM thread_events')) {
                heldReads++
              }

              return statement
            }),
          ),
        )

        return yield* runInput(id, 'Finish the command.')
      }).pipe(Effect.provide(inProcess(database, first.layer)), Effect.scoped)

      const resumed = yield* runInput(id, 'Continue.').pipe(
        Effect.provide(inProcess(database, second.layer)),
        Effect.scoped,
      )

      return {
        sessionId,
        heldReads,
        closedInProcess: closures(collected),
        closedAfterRestart: closures(resumed),
        notesInProcess: sessionNotes(first.requestAt(2)),
        notesAfterRestart: sessionNotes(second.requestAt(0)),
      }
    }).pipe(Effect.timeout('30 seconds')),
  )
}

let restarted: Awaited<ReturnType<typeof resumeAfterRestart>>
let collected: Awaited<ReturnType<typeof collectBeforeRestart>>

beforeAll(async () => {
  const [afterRestart, afterCollection] = await Promise.all([
    resumeAfterRestart(),
    collectBeforeRestart(),
  ])

  restarted = afterRestart

  collected = afterCollection
})

afterAll(() => rm(project, { recursive: true, force: true }))

test('a run after a restart records the lost command session and tells the model before the new input', () => {
  expect(restarted.closedBeforeRestart).toEqual([])
  expect(restarted.closedAfterRestart).toEqual([{ sessionId: restarted.sessionId, reason: 'Lost' }])
  expect(restarted.order).toEqual(['InputAccepted', 'CommandSessionClosed', 'InputAccepted'])
  expect(restarted.notes).toEqual([expect.stringContaining(`session ${restarted.sessionId}.`)])
})

test('a held command session stays open across runs and its collected exit leaves no note', () => {
  expect(collected.heldReads).toBe(1)
  expect(collected.closedInProcess).toEqual([{ sessionId: collected.sessionId, reason: 'Exited' }])
  expect(collected.closedAfterRestart).toEqual(collected.closedInProcess)
  expect(collected.notesInProcess).toEqual([])
  expect(collected.notesAfterRestart).toEqual([])
})

test('overlapping resumes report each lost command session once', async () => {
  const id = ThreadId.make('overlap')
  const runId = RunId.make('prior')
  const database = join(project, 'overlap.sqlite')
  const provider = scriptedProvider([reply('Noted.')])
  const release = Deferred.makeUnsafe<void>()

  const commands = Layer.effect(
    CommandSessions,
    Effect.map(CommandSessions, (sessions) => ({
      ...sessions,
      sessionIds: (thread: ThreadId) =>
        Deferred.await(release).pipe(Effect.andThen(sessions.sessionIds(thread))),
    })),
  ).pipe(Layer.provide(CommandSessions.layer))

  const events = await Effect.gen(function* () {
    const loop = yield* AgentLoop
    const store = yield* ThreadStore

    yield* store.appendBatch(id, [
      { _tag: 'CommandSessionOpened', runId, sessionId: 17 },
      { _tag: 'RunEnded', runId },
    ])

    yield* loop.submit(id, 'Continue.', 'Interrupt')

    const first = yield* Effect.forkChild(loop.run(id), { startImmediately: true })
    const second = yield* Effect.forkChild(loop.run(id), { startImmediately: true })

    yield* Deferred.succeed(release, undefined)

    yield* Fiber.joinAll([first, second])

    return yield* store.read(id)
  }).pipe(Effect.provide(inProcess(database, provider.layer, commands)), Effect.runPromise)

  expect(closures(events)).toEqual([{ sessionId: 17, reason: 'Lost' }])
  expect(sessionNotes(provider.requestAt(0))).toEqual([expect.stringContaining('session 17.')])
})

const failedWrite = (
  rejected: 'CommandSessionClosed' | 'RunEnded',
  decision: 'Continue' | 'End',
) => {
  const id = ThreadId.make(`${rejected}-${decision}`)
  const runId = RunId.make('interrupted')
  const filename = join(project, `${id}.sqlite`)

  const pause = Effect.gen(function* () {
    const loop = yield* AgentLoop
    const store = yield* ThreadStore
    const inputId = yield* loop.submit(id, 'Run a command.', 'Interrupt')

    yield* store.appendBatch(id, [
      { _tag: 'InputAccepted', runId, inputId },
      { _tag: 'CommandSessionOpened', runId, sessionId: 23 },
      {
        _tag: 'ResponseEnded',
        runId,
        responseId: ResponseId.make('final'),
        decision,
        model: 'stub',
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        promptCharacters: 10,
      },
    ])

    using database = new Database(filename)

    database.run(`
      CREATE TRIGGER reject_write BEFORE INSERT ON thread_events
      WHEN json_extract(NEW.payload, '$._tag') = '${rejected}'
      BEGIN SELECT RAISE(ABORT, 'write failed'); END
    `)

    expect(yield* Effect.flip(loop.run(id))).toMatchObject({
      _tag: 'ThreadStoreError',
      operation: 'append',
    })

    const event = (yield* store.read(id)).at(-1)

    expect(event).toMatchObject({
      _tag: 'RunPaused',
      runId,
      reason: 'ThreadStoreFailed',
    })

    return event
  })

  return { id, runId, filename, pause }
}

test.each([
  ['CommandSessionClosed', 'Continue'],
  ['RunEnded', 'End'],
] as const)('keeps a failed %s write after %s as an ordinary pause', async (rejected, decision) => {
  const { filename, pause } = failedWrite(rejected, decision)
  const provider = scriptedProvider([])

  const event = await pause.pipe(
    Effect.provide(inProcess(filename, provider.layer)),
    Effect.runPromise,
  )

  expect(event).not.toHaveProperty('pendingEnd')
})

test('a failed session closure pauses the run and preserves a committed final answer', async () => {
  const { id, runId, filename, pause } = failedWrite('CommandSessionClosed', 'End')
  const provider = scriptedProvider([])

  await Effect.gen(function* () {
    const loop = yield* AgentLoop
    const store = yield* ThreadStore

    const first = yield* pause

    expect(first).toMatchObject({ pendingEnd: 'CommandSessionClosure' })
    expect(yield* Effect.flip(loop.run(id))).toMatchObject({ operation: 'append' })
    expect((yield* store.read(id)).at(-1)).toEqual(first)

    yield* store.append(id, {
      _tag: 'ThreadNoticeQueued',
      notice: NoticeId.make('hold'),
      source: ThreadId.make('lead'),
      text: 'Hold.',
    })

    expect(yield* Effect.flip(loop.run(id))).toMatchObject({ operation: 'append' })
    expect((yield* store.read(id)).at(-1)).toMatchObject({ _tag: 'ThreadNoticeQueued' })

    yield* store.append(id, {
      _tag: 'BoardReportDelivered',
      objective: ObjectiveId.make('prior'),
      revision: 4,
      deliveryId: 'late-report',
      text: 'Prior review passed.',
    })

    expect(yield* Effect.flip(loop.run(id))).toMatchObject({ operation: 'append' })
    expect((yield* store.read(id)).at(-1)).toMatchObject({ _tag: 'BoardReportDelivered' })

    using database = new Database(filename)

    database.run('DROP TRIGGER reject_write')

    yield* loop.run(id)

    expect((yield* store.read(id)).slice(-2)).toMatchObject([
      { _tag: 'CommandSessionClosed', runId, sessionId: 23, reason: 'Lost' },
      { _tag: 'RunEnded', runId },
    ])

    expect(provider.requests).toEqual([])
  }).pipe(Effect.provide(inProcess(filename, provider.layer)), Effect.runPromise)
})
