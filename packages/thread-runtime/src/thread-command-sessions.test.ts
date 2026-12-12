import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import type { ModelProvider, ModelRequest } from '@harness/agent-loop/model-provider'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, Layer, Stream } from 'effect'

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
      code: 'text((await tools.exec_command({ shell: "/bin/sh", login: false, stream_stdin: true, cmd: "read text", yield_time_ms: 250 })).session_id)',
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

const inProcess = (database: string, provider: Layer.Layer<ModelProvider>) =>
  harnessRuntimeLayer(database, project, {
    model: 'stub',
    thinking: 'low',
    speed: 'standard',
    systemPrompt: 'Run commands.',
  }).pipe(Layer.provide([provider, workToolServices(database), RunObserver.silent]))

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

  const first = scriptedProvider([
    startCommand,
    reply('Started the command.'),
    () =>
      Stream.make(
        toolCall('exec', 'finish-command', {
          code: `text((await tools.write_stdin({ session_id: ${sessionId}, chars: "done\\n", yield_time_ms: 5000 })).exit_code)`,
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

        return yield* runInput(id, 'Finish the command.')
      }).pipe(Effect.provide(inProcess(database, first.layer)), Effect.scoped)

      const resumed = yield* runInput(id, 'Continue.').pipe(
        Effect.provide(inProcess(database, second.layer)),
        Effect.scoped,
      )

      return {
        sessionId,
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
  expect(collected.closedInProcess).toEqual([{ sessionId: collected.sessionId, reason: 'Exited' }])
  expect(collected.closedAfterRestart).toEqual(collected.closedInProcess)
  expect(collected.notesInProcess).toEqual([])
  expect(collected.notesAfterRestart).toEqual([])
})
