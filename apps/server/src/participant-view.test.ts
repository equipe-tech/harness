import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ParticipantMessage } from '@harness/contracts/participants'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Context, Effect, FileSystem, Layer } from 'effect'
import type { Scope } from 'effect'
import { SqlClient, Statement } from 'effect/sql'
import { TestClock } from 'effect/testing'

import { recordPlans, threadScans } from '../../../packages/agent-loop/src/event-scan.test-utils.ts'
import { workspaceCatalogTables } from '../../../packages/agent-loop/src/workspace-catalog.fixture.ts'
import { participantView } from './participant-view.ts'
import {
  ended,
  fails,
  fromPeer,
  startedTests,
  userStops,
} from './thread-requests.events.fixture.ts'

const conversation = ThreadId.make('owner')
const participant = ThreadId.make('alpha')
const second = ThreadId.make('beta')
const runId = RunId.make('work')
const next = RunId.make('resume')
const inputId = InputId.make('directed')
const toolCallId = ToolCallId.make('ask')
const secret = 'PRIVATE_SENTINEL'

const privateInput = (id: string) =>
  ({
    _tag: 'InputQueued',
    inputId: InputId.make(id),
    text: secret,
    delivery: 'Interrupt',
    attachments: [],
    mentions: [],
  }) as const

const directed = (text: string) => ({ ...privateInput(text), text, conversation })

const accepted = (input: string, run = runId) =>
  ({
    _tag: 'InputAccepted',
    inputId: InputId.make(input),
    runId: run,
  }) as const

const reply = (text: string, run = runId, response = 'final'): ThreadEventData => ({
  _tag: 'ItemCompleted',
  item: { _tag: 'AssistantText', text },
  runId: run,
  responseId: ResponseId.make(response),
})

const asked: ThreadEventData = {
  _tag: 'QuestionAsked',
  runId,
  toolCallId,
  questions: [{ question: secret, field: 'ShortText', options: [] }],
}

const answered: ThreadEventData = {
  _tag: 'QuestionAnswered',
  runId,
  toolCallId,
  text: secret,
  inputId: InputId.make('answer'),
}

const held: ThreadEventData = { _tag: 'RunEnded', runId, waits: [{ id: 1, runId }] }

const continued = (...ids: ReadonlyArray<number>): ReadonlyArray<ThreadEventData> => [
  {
    ...privateInput('resume'),
    delivery: 'FollowUp',
    background: ids.map((id) => ({ id, status: 'completed' })),
  },
  accepted('resume', next),
  reply('Report', next),
  ended(next),
]

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const filename = join(yield* fs.makeTempDirectoryScoped(), 'participants.sqlite')
  using db = new Database(filename)

  db.exec(`
    PRAGMA journal_mode = WAL;
    ${workspaceCatalogTables}
    ALTER TABLE threads ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE workspace_settings (name TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE thread_participants (conversation TEXT, participant TEXT PRIMARY KEY);
    INSERT INTO threads (id, cwd, project) VALUES
      ('owner', '/project', NULL), ('alpha', '/checkout', '/project'), ('beta', '/project', NULL);
    INSERT INTO thread_participants VALUES ('owner', 'alpha'), ('owner', 'beta');
  `)

  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(filename)), ThreadStore)
  const sql = Context.get(yield* Layer.build(threadDatabaseReader(filename)), SqlClient.SqlClient)
  const read = participantView(sql, conversation)

  yield* TestClock.setTime(10)

  return {
    sql,
    read,
    view: (id: ThreadId) => participantView(sql, id),
    append: (...events: ReadonlyArray<ThreadEventData>) => store.appendBatch(participant, events),
    store,
    change: (statement: string) => {
      using connection = new Database(filename)

      connection.exec(statement)
    },
  }
})

const run = <E>(effect: Effect.Effect<void, E, FileSystem.FileSystem | Scope.Scope>) =>
  effect.pipe(
    Effect.scoped,
    Effect.provide([BunFileSystem.layer, TestClock.layer()]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const sent = { participant, inputId, at: 10, text: 'directed' }

test('seeks the directed inputs and their runs without scanning participant histories', () =>
  run(
    Effect.gen(function* () {
      const { read, append, sql } = yield* fixture
      const { transformer, plans } = recordPlans()

      yield* append(directed(inputId), accepted(inputId), reply('Done'), ended(runId))

      yield* read.pipe(Effect.provideService(Statement.CurrentTransformer, transformer))

      const steps = yield* plans(sql)

      expect(steps.join('\n')).toMatch(/thread_events_conversation \(<expr>=\?\)/u)
      expect(threadScans(steps)).toEqual([])
    }),
  ))

test('observes a concurrent cancellation only on the next snapshot', () =>
  run(
    Effect.gen(function* () {
      const { read, append } = yield* fixture

      yield* append(directed(inputId), accepted(inputId))

      const cancel: Statement.Transformer = (statement) =>
        statement.compile()[0].includes('thread_events_conversation')
          ? append(userStops(runId)).pipe(Effect.orDie, Effect.as(statement))
          : Effect.succeed(statement)

      const first = yield* read.pipe(Effect.provideService(Statement.CurrentTransformer, cancel))

      expect(first.messages).toEqual([{ ...sent, state: 'Running' }])
      expect((yield* read).messages).toEqual([{ ...sent, state: 'Cancelled' }])
    }),
  ))

test('shares only the directed message and the final answer of its own run', () =>
  run(
    Effect.gen(function* () {
      const { read, view, append, store } = yield* fixture
      const other = RunId.make('private')

      yield* append(
        privateInput('private'),
        accepted('private', other),
        reply(secret, other),
        ended(other),
        { ...directed(secret), conversation: second },
        directed(inputId),
      )

      expect((yield* read).messages).toEqual([{ ...sent, state: 'Queued' }])

      yield* append(accepted(inputId), reply(secret, runId, 'progress'))

      expect((yield* read).messages).toEqual([{ ...sent, state: 'Running' }])

      yield* append(
        reply('Ready.'),
        reply(secret, other),
        reply('Checks passed.'),
        ended(runId),
        reply(secret),
      )

      yield* store.appendBatch(second, [
        privateInput(inputId),
        accepted(inputId),
        reply(secret),
        ended(runId),
      ])

      expect(yield* read).toEqual({
        conversation,
        participants: [participant, second],
        collaboration: true,
        messages: [{ ...sent, state: 'Completed', answer: 'Ready.\n\nChecks passed.' }],
      })

      expect(yield* view(participant)).toEqual({
        conversation: participant,
        origin: conversation,
        participants: [],
        messages: [],
        collaboration: true,
      })
    }),
  ))

test('keeps questions and their answers private, even if the run ends successfully', () =>
  run(
    Effect.gen(function* () {
      const { read, append } = yield* fixture

      yield* append(directed(inputId), accepted(inputId), asked)

      expect((yield* read).messages).toEqual([{ ...sent, state: 'Waiting' }])

      yield* append(answered, reply(secret), ended(runId))

      expect((yield* read).messages).toEqual([{ ...sent, state: 'TakenOver' }])
    }),
  ))

test('never attributes a run with another admission in either order', () =>
  run(
    Effect.gen(function* () {
      const { read, append } = yield* fixture

      yield* append(
        privateInput('earlier'),
        accepted('earlier'),
        directed(inputId),
        accepted(inputId),
        reply(secret),
        ended(runId),
        directed('another'),
        accepted('another', next),
        privateInput('later'),
        accepted('later', next),
        reply(secret, next),
        ended(next),
      )

      expect((yield* read).messages).toEqual([
        { ...sent, state: 'TakenOver' },
        { ...sent, inputId: InputId.make('another'), text: 'another', state: 'TakenOver' },
      ])
    }),
  ))

test('follows the work across a wait without reporting progress or unrelated runs', () =>
  run(
    Effect.gen(function* () {
      const { read, append } = yield* fixture
      const peer = RunId.make('peer')

      yield* append(
        directed(inputId),
        accepted(inputId),
        startedTests(runId, 1),
        reply(secret),
        held,
      )

      expect((yield* read).messages).toEqual([{ ...sent, state: 'Waiting' }])

      yield* append(
        ...fromPeer(InputId.make('foreign'), peer),
        reply(secret, peer),
        ended(peer),
        ...continued(1),
      )

      expect((yield* read).messages).toEqual([{ ...sent, state: 'Completed', answer: 'Report' }])
    }),
  ))

test('a cancelled background wait never publishes the interim answer', () =>
  run(
    Effect.gen(function* () {
      const { read, append, store } = yield* fixture

      yield* append(
        directed(inputId),
        accepted(inputId),
        startedTests(runId, 1),
        reply(secret),
        held,
      )

      yield* store.acknowledgeWait(participant, 1)

      expect((yield* read).messages).toEqual([{ ...sent, state: 'Cancelled' }])
    }),
  ))

for (const [name, events] of [
  ['reports waits of other work together', continued(1, 2)],
  ['starts with a peer request', [...fromPeer(InputId.make('peer'), next), ...continued(1)]],
  ['follows a private answer', [answered, ...continued(1)]],
  [
    'follows private user input',
    [privateInput('user'), accepted('user', RunId.make('user')), ...continued(1)],
  ],
] as const) {
  test('hides a continuation that ' + name, () =>
    run(
      Effect.gen(function* () {
        const { read, append } = yield* fixture

        yield* append(directed(inputId), accepted(inputId), reply(secret), held, ...events)

        expect((yield* read).messages).toEqual([{ ...sent, state: 'TakenOver' }])
      }),
    ),
  )
}

const stopped: ReadonlyArray<readonly [ThreadEventData, ParticipantMessage['state']]> = [
  [userStops(runId), 'Cancelled'],
  [fails(runId), 'Failed'],
  [{ _tag: 'ProviderAccountChanged', runId }, 'Failed'],
  [{ _tag: 'RunPaused', runId, reason: 'ProviderFailed', message: secret }, 'Paused'],
]

for (const [stop, state] of stopped) {
  test('never publishes a response after ' + stop._tag, () =>
    run(
      Effect.gen(function* () {
        const { read, append } = yield* fixture

        yield* append(
          directed(inputId),
          accepted(inputId),
          reply(secret),
          stop,
          reply(secret),
          ended(runId),
        )

        expect((yield* read).messages).toEqual([{ ...sent, state }])
      }),
    ),
  )
}

test('uses the first settlement and never falls back to progress when the last response is empty', () =>
  run(
    Effect.gen(function* () {
      const { read, append } = yield* fixture

      yield* append(
        directed(inputId),
        { _tag: 'InputWithdrawn', inputId },
        accepted(inputId),
        reply(secret),
        ended(runId),
        directed('empty'),
        accepted('empty', next),
        reply(secret, next, 'progress'),
        {
          _tag: 'ResponseEnded',
          runId: next,
          responseId: ResponseId.make('empty'),
          model: 'test',
          decision: 'End',
          usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 },
          promptCharacters: 10,
        },
        ended(next),
      )

      expect((yield* read).messages).toEqual([
        { ...sent, state: 'Cancelled' },
        { ...sent, text: 'empty', inputId: InputId.make('empty'), state: 'Completed' },
      ])
    }),
  ))

test('limits the merged page across participants and orders timestamp ties by sequence and thread', () =>
  run(
    Effect.gen(function* () {
      const { read, append, store } = yield* fixture

      yield* append(...Array.from({ length: 49 }, (_, index) => directed(String(index))))

      yield* store.append(second, directed('first'))

      yield* TestClock.setTime(20)

      yield* store.append(second, directed('newest'))

      const { messages } = yield* read

      expect(messages).toHaveLength(50)
      expect(messages[0]?.text).toBe('first')
      expect(messages[1]?.text).toBe('1')
      expect(messages[48]?.text).toBe('48')

      expect(messages[49]).toEqual({
        participant: second,
        inputId: InputId.make('newest'),
        text: 'newest',
        state: 'Queued',
        at: 20,
      })
    }),
  ))

test('suspends archived links both ways, restores their history, and honors project visibility', () =>
  run(
    Effect.gen(function* () {
      const { read, view, append, change } = yield* fixture

      yield* append(directed(inputId))

      change("UPDATE threads SET archived_at = 1 WHERE id = 'alpha'")

      expect(yield* read).toEqual({
        conversation,
        participants: [second],
        collaboration: true,
        messages: [],
      })

      expect(yield* Effect.flip(view(participant))).toMatchObject({ reason: 'NotFound' })

      change(`
      UPDATE threads SET archived_at = 1 WHERE id = 'owner';
      UPDATE threads SET archived_at = NULL WHERE id = 'alpha';
    `)

      expect((yield* view(participant)).origin).toBeUndefined()

      change(`
      UPDATE threads SET archived_at = NULL;
      INSERT INTO workspace_settings VALUES ('coordination', 'false');
      UPDATE threads SET project = '/another' WHERE id = 'beta';
    `)

      expect(yield* read).toEqual({
        conversation,
        participants: [participant],
        collaboration: false,
        messages: [{ ...sent, state: 'Queued' }],
      })

      change("INSERT INTO projects (path, removed_at) VALUES ('/project', 1)")

      expect(yield* Effect.flip(read)).toMatchObject({ reason: 'NotFound' })
    }),
  ))

test('rejects workers, side chats, unplaced starts and deleted peers even with stale links', () =>
  run(
    Effect.gen(function* () {
      const { read, view, append, change } = yield* fixture

      yield* append(directed(inputId))

      change(`
      UPDATE threads SET coordinator = 'owner' WHERE id = 'alpha';
      UPDATE threads SET side_access = 'ReadOnly' WHERE id = 'beta';
    `)

      expect((yield* read).participants).toEqual([])
      expect(yield* Effect.flip(view(participant))).toMatchObject({ reason: 'NotFound' })
      expect(yield* Effect.flip(view(second))).toMatchObject({ reason: 'NotFound' })

      change(`
      DELETE FROM threads WHERE id = 'alpha';
      UPDATE threads SET side_access = NULL WHERE id = 'beta';
      INSERT INTO thread_starts (id) VALUES ('beta');
    `)

      expect(yield* read).toEqual({
        conversation,
        participants: [],
        messages: [],
        collaboration: true,
      })
    }),
  ))
