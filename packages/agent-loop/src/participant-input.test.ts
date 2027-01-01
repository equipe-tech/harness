import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { InputId, NoticeId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, FileSystem, Layer, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { loopLayer, scriptedProvider, signal, stop } from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { residentDatabaseWorkers } from './thread-database.ts'
import { commitThreadInput, isAgentInputDenied } from './thread-input.ts'
import { commitNotice } from './thread-notices.ts'
import { initialRunInput, pendingInput } from './thread-projections.ts'
import { projectPendingQuestion } from './thread-status.ts'
import { readInputReceiptEvents, ThreadStore } from './thread-store.ts'
import { workspaceCatalogTables } from './workspace-catalog.fixture.ts'

const conversation = ThreadId.make('origin')
const participant = ThreadId.make('participant')
const inputId = InputId.make('directed')
const text = 'Check the build.'
const runId = RunId.make('private')

const fixture = <E>(
  writer: 'Direct' | 'Worker',
  program: (
    store: ThreadStore['Service'],
    db: Database,
    filename: string,
  ) => Effect.Effect<void, E>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
    using db = new Database(filename)

    db.exec(`
      ${workspaceCatalogTables}
      ALTER TABLE threads ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE workspace_settings (name TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE thread_participants (conversation TEXT NOT NULL, participant TEXT PRIMARY KEY);
      INSERT INTO threads (id, cwd, project) VALUES
        ('origin', '/project', NULL), ('participant', '/checkout', '/project'), ('nested', '/project', NULL);
      INSERT INTO thread_participants VALUES ('origin', 'participant'), ('participant', 'nested');
    `)

    yield* TestClock.setTime(100)

    yield* ThreadStore.use((store) => program(store, db, filename)).pipe(
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(writer === 'Worker' ? residentDatabaseWorkers(filename) : Layer.empty),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide([BunFileSystem.layer, TestClock.layer()]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const submit = (
  store: ThreadStore['Service'],
  from = conversation,
  requestedAt = 100,
  id = inputId,
) =>
  commitThreadInput(
    store,
    participant,
    {
      inputId: id,
      text,
      attachmentIds: [],
      mentions: [],
      delivery: 'Interrupt',
      account: undefined,
      deferred: { conversation: from, requestedAt },
    },
    false,
    undefined,
  )

const refused = { _tag: 'DeferredInputRefused', reason: 'DeliveryChanged' }
const busy = { _tag: 'DeferredInputRefused', reason: 'Busy' }

const queued = {
  _tag: 'InputQueued',
  inputId,
  text,
  delivery: 'Interrupt',
  attachments: [],
  mentions: [],
} as const

for (const writer of ['Direct', 'Worker'] as const) {
  test(`${writer} rechecks the direct participant link when sharing a result`, () =>
    fixture(writer, (store, db) =>
      Effect.gen(function* () {
        const share = commitNotice(
          store,
          conversation,
          { notice: NoticeId.make('result'), source: participant, text: 'Ready.' },
          { coordination: { source: participant, target: conversation, participantAnswer: true } },
        )

        db.exec(
          "UPDATE thread_participants SET conversation = 'nested' WHERE participant = 'participant'",
        )

        expect(yield* share).toBe('refused')
        expect(yield* store.read(conversation)).toEqual([])

        db.exec(
          "UPDATE thread_participants SET conversation = 'origin' WHERE participant = 'participant'",
        )

        expect(yield* share).toBe('queued')

        expect(yield* store.read(conversation)).toMatchObject([
          { _tag: 'ThreadNoticeQueued', source: participant, text: 'Ready.' },
        ])
      }),
    ))

  test(`${writer} checks the exact participant link and both coordinators at append`, () =>
    fixture(writer, (store, db, filename) =>
      Effect.gen(function* () {
        const changed = (change: string) =>
          submit({
            ...store,
            appendBatch: (...args) => {
              db.exec(change)

              return store.appendBatch(...args)
            },
          })

        for (const change of [
          "UPDATE thread_participants SET conversation = 'nested' WHERE participant = 'participant'",
          "UPDATE threads SET project = '/other' WHERE id = 'participant'",
          "INSERT INTO projects (path, removed_at) VALUES ('/project', 100)",
          "INSERT INTO workspace_settings VALUES ('coordination', 'false')",
          "INSERT INTO background_waits (thread_id, id, run_id, name) VALUES ('participant', 1, 'run', 'check')",
          "INSERT INTO request_waits (thread_id, request, target) VALUES ('participant', 'request', 'nested')",
          ...['origin', 'participant'].flatMap((id) => [
            `UPDATE threads SET read_only = 1 WHERE id = '${id}'`,
            `UPDATE threads SET archived_at = 100 WHERE id = '${id}'`,
            `UPDATE threads SET coordinator = 'worker' WHERE id = '${id}'`,
            `UPDATE threads SET side_access = 'ReadOnly' WHERE id = '${id}'`,
            `INSERT INTO thread_starts (id) VALUES ('${id}')`,
          ]),
        ]) {
          expect(yield* Effect.flip(changed(change))).toMatchObject(refused)

          db.exec(`
            UPDATE thread_participants SET conversation = 'origin' WHERE participant = 'participant';
            UPDATE threads SET read_only = 0, archived_at = NULL, coordinator = NULL, side_access = NULL;
            UPDATE threads SET project = '/project' WHERE id = 'participant';
            DELETE FROM thread_starts;
            DELETE FROM projects;
            DELETE FROM workspace_settings;
            DELETE FROM background_waits;
            DELETE FROM request_waits;
          `)
        }

        expect(yield* store.read(participant)).toEqual([])
        expect(yield* submit(store)).toEqual({ inputId, interrupt: false })
        expect(yield* submit(store, conversation, 101)).toEqual({ inputId, interrupt: false })

        expect(yield* Effect.flip(submit(store, ThreadId.make('nested')))).toMatchObject({
          _tag: 'InputIdConflict',
        })

        expect(yield* readInputReceiptEvents(filename, participant, inputId)).toMatchObject([
          { _tag: 'InputQueued', text, conversation, inputId },
        ])

        expect(yield* store.read(participant)).toHaveLength(1)
        expect(yield* store.read(conversation)).toEqual([])
      }),
    ))

  test(`${writer} refuses a stale admission when private input wins the append`, () =>
    fixture(writer, (store) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          submit({
            ...store,
            appendBatch: (...args) =>
              Effect.andThen(store.append(participant, queued), store.appendBatch(...args)),
          }),
        )

        expect(error).toMatchObject(refused)
        expect(yield* store.read(participant)).toMatchObject([queued])
        expect((yield* store.read(participant))[0]).not.toHaveProperty('conversation')
      }),
    ))

  test(`${writer} rechecks participant access and the exact pending receipt at acceptance`, () =>
    fixture(writer, (store, db) =>
      Effect.gen(function* () {
        const provider = scriptedProvider([stop])

        const changes = [
          "UPDATE threads SET archived_at = 101 WHERE id = 'origin'",
          "UPDATE threads SET read_only = 1 WHERE id = 'participant'",
          "UPDATE thread_participants SET conversation = 'nested' WHERE participant = 'participant'",
          "INSERT INTO workspace_settings VALUES ('coordination', 'false')",
          "UPDATE pending_participant_inputs SET input_id = 'different'",
        ]

        for (const [index, change] of changes.entries()) {
          const id = InputId.make(`review-${index}`)

          const boundary = Layer.succeed(ThreadStore, {
            ...store,
            appendBatch: (...args) => {
              if (args[1][0]?._tag === 'InputAccepted') {
                db.exec(change)
              }

              return store.appendBatch(...args)
            },
          })

          yield* submit(store, conversation, 100, id)

          const denied = yield* AgentLoop.use((loop) =>
            loop.run(participant, { conversation, inputId: id }),
          ).pipe(Effect.provide(loopLayer(provider.layer, [], boundary)), Effect.flip)

          expect(isAgentInputDenied(denied)).toBe(true)
          expect(provider.requests).toHaveLength(0)

          expect((yield* store.read(participant)).slice(-2)).toMatchObject([
            { _tag: 'InputQueued', inputId: id },
            { _tag: 'InputWithdrawn', inputId: id },
          ])

          db.exec(`
            UPDATE threads SET archived_at = NULL, read_only = 0;
            UPDATE thread_participants SET conversation = 'origin' WHERE participant = 'participant';
            DELETE FROM workspace_settings;
          `)
        }
      }),
    ))
}

test('only the directed launch with the matching conversation and input ID can take its receipt', () =>
  fixture('Direct', (store) =>
    Effect.gen(function* () {
      yield* submit(store)

      const events = yield* store.read(participant)
      const other = InputId.make('next')

      expect(initialRunInput(events)).toEqual([])
      expect(initialRunInput(events, 'NonAgent')).toEqual([])
      expect(initialRunInput(events, { agent: [inputId] })).toEqual([])
      expect(initialRunInput(events, { conversation, inputId: other })).toEqual([])

      expect(initialRunInput(events, { conversation: ThreadId.make('nested'), inputId })).toEqual(
        [],
      )

      yield* store.append(participant, { ...queued, inputId: other, text: '', continuation: true })

      const mixed = yield* store.read(participant)

      expect(pendingInput(mixed).map((event) => event.inputId)).toEqual([other])
      expect(initialRunInput(mixed, 'NonAgent').map((event) => event.inputId)).toEqual([other])

      expect(
        initialRunInput(mixed, { conversation, inputId }).map((event) => event.inputId),
      ).toEqual([inputId])
    }),
  ))

test('cancelling a pending directed input withdraws it without admitting it to a run', () =>
  fixture('Direct', (store) =>
    Effect.gen(function* () {
      yield* submit(store)

      yield* AgentLoop.use((loop) => loop.cancelInput(participant, inputId)).pipe(
        Effect.provide(
          loopLayer(scriptedProvider([]).layer, [], Layer.succeed(ThreadStore, store)),
        ),
      )

      expect((yield* store.read(participant)).map(({ _tag }) => _tag)).toEqual([
        'InputQueued',
        'InputWithdrawn',
      ])
    }),
  ))

test('keeps a private receipt private and never mixes a held input into a directed run', () =>
  fixture('Direct', (store) =>
    Effect.gen(function* () {
      yield* store.append(participant, queued)

      expect(yield* Effect.flip(submit(store))).toMatchObject({ _tag: 'InputIdConflict' })

      yield* store.appendBatch(participant, [
        { _tag: 'InputWithdrawn', inputId },
        { ...queued, inputId: InputId.make('private') },
        { _tag: 'ProviderAccountChanged', runId },
      ])

      expect(
        yield* Effect.flip(submit(store, conversation, 100, InputId.make('other'))),
      ).toMatchObject(busy)

      expect((yield* store.read(participant)).at(0)).not.toHaveProperty('conversation')
      expect(yield* store.read(participant)).toHaveLength(4)
    }),
  ))

const send = (loop: AgentLoop['Service']) =>
  loop.submit(
    participant,
    text,
    'Interrupt',
    InputId.make('message'),
    [],
    undefined,
    undefined,
    [],
    undefined,
    undefined,
    { conversation, requestedAt: 100 },
  )

test('does not answer a participant question or override a stop at the request instant', () =>
  fixture('Direct', (store) =>
    Effect.gen(function* () {
      const toolCallId = ToolCallId.make('ask')

      yield* store.appendBatch(participant, [
        { _tag: 'InputAccepted', runId, inputId: InputId.make('private') },
        {
          _tag: 'QuestionAsked',
          runId,
          toolCallId,
          questions: [{ question: 'Where?', field: 'ShortText', options: [] }],
        },
      ])

      expect(yield* Effect.flip(submit(store))).toMatchObject(busy)
      expect(projectPendingQuestion(yield* store.read(participant))).toMatchObject({ toolCallId })

      yield* store.append(participant, { _tag: 'RunCancelled', runId })

      expect(yield* Effect.flip(submit(store))).toMatchObject({
        _tag: 'DeferredInputRefused',
        reason: 'Stopped',
      })

      expect(yield* submit(store, conversation, 101)).toEqual({ inputId, interrupt: false })
    }),
  ))

test('rejects a directed interruption and delivers a later message as ordinary user input', () =>
  fixture('Direct', (store) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()

      const provider = scriptedProvider([
        () =>
          Stream.fromEffect(Effect.andThen(signal(started), Deferred.await(finish))).pipe(
            Stream.drain,
            Stream.concat(stop()),
          ),
        stop,
      ])

      yield* Effect.gen(function* () {
        const loop = yield* AgentLoop

        yield* loop.submit(participant, 'Private', 'Interrupt')

        const running = yield* Effect.forkChild(loop.run(participant))

        yield* Deferred.await(started)

        expect(yield* Effect.flip(send(loop))).toMatchObject(busy)

        yield* signal(finish)

        yield* Fiber.join(running)

        yield* send(loop)

        yield* loop.run(participant, { conversation, inputId: InputId.make('message') })

        yield* send(loop)

        expect(provider.requests).toHaveLength(2)
        expect(provider.requestAt(0).runId).not.toBe(provider.requestAt(1).runId)

        expect(provider.requestAt(1).messages.at(-1)).toEqual({
          _tag: 'UserMessage',
          text,
          attachments: [],
          mentions: [],
        })

        const inputs = (yield* store.read(participant)).filter(
          (event) => event._tag === 'InputQueued',
        )

        expect(inputs.map((event) => event.conversation)).toEqual([undefined, conversation])
      }).pipe(Effect.provide(loopLayer(provider.layer, [], Layer.succeed(ThreadStore, store))))
    }),
  ))
