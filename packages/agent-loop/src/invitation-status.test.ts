import { expect, test } from 'bun:test'

import { ObjectiveId } from '@harness/contracts/board'
import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, Struct } from 'effect'

import { parkedRun, savedRun, thread } from './agent-loop.fixture.ts'
import { heldWaitsSql } from './background-waits.ts'
import { derivedNamesSql, peerNamesSql, savedNamesSql } from './request-waits.ts'
import { threadWaitReady } from './thread-coordination.ts'
import { sequenced } from './thread-events.test-utils.ts'
import { followRequest, requestWaited } from './thread-requests.ts'
import { ThreadStore } from './thread-store.ts'
import { collectThreadWaits } from './thread-waits.ts'
import { open, withCatalog } from './workspace-change-journal.fixture.ts'

const invitation = ObjectiveId.make('review')
const request = InputId.make('invitation:' + 'a'.repeat(64))
const target = ThreadId.make('peer')
const runId = RunId.make('invited')

const sent = {
  _tag: 'ThreadRequested',
  request,
  invitation,
  runId: savedRun,
  toolCallId: ToolCallId.make('invite'),
  target,
  text: 'Review the changes.',
  notify: false,
} as const

const input = {
  _tag: 'InputQueued',
  text: '',
  delivery: 'FollowUp',
  attachments: [],
  mentions: [],
} as const

const privateAnswer = (run: RunId): ThreadEventData => ({
  _tag: 'ItemCompleted',
  runId: run,
  responseId: ResponseId.make('private'),
  item: {
    _tag: 'AssistantText',
    get text(): string {
      throw new Error('An invitation tried to extract a private answer.')
    },
  },
})

test('an invitation never reads final text even when the projection has only its reserved ID', () => {
  const events = sequenced([
    { _tag: 'InputAccepted', runId, inputId: request },
    privateAnswer(runId),
    { _tag: 'RunEnded', runId },
  ])

  expect(followRequest(request, events)).toEqual({
    _tag: 'ThreadRequestClosed',
    request,
    targetRun: runId,
    status: 'completed',
  })
})

test('the original invitation marker protects a continuation with no origin of its own', () => {
  const marked = InputId.make('marked')
  const next = InputId.make('background')
  const resumed = RunId.make('resumed')

  const events = sequenced([
    {
      ...input,
      inputId: marked,
      origin: { kind: 'Request', request: marked, thread, invitation },
    },
    { _tag: 'InputAccepted', runId, inputId: marked },
    { _tag: 'RunEnded', runId, waits: [{ id: 1, runId }] },
    { ...input, inputId: next, continuation: true, background: [{ id: 1, status: 'completed' }] },
    { _tag: 'InputAccepted', runId: resumed, inputId: next },
    privateAnswer(resumed),
    { _tag: 'RunEnded', runId: resumed },
  ])

  expect(followRequest(marked, events)).toEqual({
    _tag: 'ThreadRequestClosed',
    request: marked,
    targetRun: resumed,
    status: 'completed',
  })
})

const parked = [sent, ...parkedRun({ join: request })]

test('an ordinary request cannot extract an answer from a saved continuation shared with an invitation', () => {
  const ordinary = InputId.make('ordinary')
  const previous = RunId.make('previous')
  const next = InputId.make('background')
  const resumed = RunId.make('resumed')

  const events = sequenced([
    { ...input, inputId: ordinary, origin: { kind: 'Request', request: ordinary, thread } },
    { _tag: 'InputAccepted', runId: previous, inputId: ordinary },
    { _tag: 'RunEnded', runId: previous, waits: [{ id: 1, runId: previous }] },
    { ...input, inputId: request, origin: { kind: 'Request', request, thread, invitation } },
    { _tag: 'InputAccepted', runId, inputId: request },
    {
      _tag: 'RunEnded',
      runId,
      waits: [
        { id: 1, runId: previous },
        { id: 2, runId },
      ],
    },
    {
      ...input,
      inputId: next,
      continuation: true,
      background: [
        { id: 1, status: 'completed' },
        { id: 2, status: 'completed' },
      ],
    },
    { _tag: 'InputAccepted', runId: resumed, inputId: next },
    privateAnswer(resumed),
    { _tag: 'RunEnded', runId: resumed },
  ])

  expect(followRequest(ordinary, events)).toEqual({
    _tag: 'ThreadRequestClosed',
    request: ordinary,
    targetRun: previous,
    status: 'taken_over',
  })
})

test('collecting an old invitation wait cancels it without asking for an outcome', () =>
  ThreadStore.use((store) =>
    Effect.gen(function* () {
      const events = yield* store.appendBatch(thread, parked)

      yield* collectThreadWaits(store, thread, events, Effect.succeed, {
        allowed: () => Effect.succeed('Requests'),
        execute: () => Effect.die('Invitation wait requested an outcome.'),
      })

      expect((yield* store.read(thread)).at(-1)).toMatchObject({
        _tag: 'ToolCallFinished',
        toolCallId: 'join',
        outcome: { _tag: 'Cancelled' },
      })
    }),
  ).pipe(
    Effect.provide(ThreadStore.sqlite(':memory:')),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))

test('a saved legacy invitation result cannot wake the sender', () => {
  const events = sequenced([
    ...parked,
    {
      _tag: 'ToolCallFinished',
      runId: savedRun,
      toolCallId: ToolCallId.make('join'),
      outcome: { _tag: 'Completed', content: JSON.stringify({ request, status: 'completed' }) },
    },
  ])

  expect(threadWaitReady(events, savedRun)).toBe(false)
  expect(requestWaited(events, request)).toBe(false)
})

test('a cancelled invitation wait does not block an ordinary reply in the same legacy batch', () => {
  const events = sequenced([
    sent,
    ...parkedRun({ join: request, ordinary: 'job' }),
    {
      _tag: 'ToolCallFinished',
      runId: savedRun,
      toolCallId: ToolCallId.make('join'),
      outcome: { _tag: 'Cancelled' },
    },
    {
      _tag: 'ToolCallFinished',
      runId: savedRun,
      toolCallId: ToolCallId.make('ordinary'),
      outcome: { _tag: 'Completed', content: '{"request":"job","status":"completed"}' },
    },
  ])

  expect(threadWaitReady(events, savedRun)).toBe(true)
})

test('an intact wait index never projects stale invitations alongside an ordinary wait', () =>
  withCatalog((filename) =>
    Effect.gen(function* () {
      const marked = InputId.make('marked')
      const ordinary = InputId.make('ordinary')
      const other = ThreadId.make('other')

      yield* ThreadStore.use((store) =>
        store.appendBatch(thread, [
          sent,
          { ...sent, request: marked },
          { ...Struct.omit(sent, ['invitation']), target: other, request: ordinary, notify: true },
        ]),
      ).pipe(Effect.provide(ThreadStore.sqlite(filename)))

      const names = yield* open(filename, (_read, db) =>
        Effect.sync(() => {
          db.exec(`
            ALTER TABLE threads ADD COLUMN coordinator TEXT;
            ALTER TABLE threads ADD COLUMN archived_at INTEGER;
            ALTER TABLE threads ADD COLUMN project TEXT;
            ALTER TABLE threads ADD COLUMN cwd TEXT;
            INSERT INTO threads (id, title, cwd) VALUES
              ('thread', 'Sender', '/project'), ('peer', 'Private', '/project'), ('other', 'Client', '/project');
          `)

          db.run(
            'INSERT INTO request_waits(thread_id, request, target) VALUES (?, ?, ?), (?, ?, ?)',
            [thread, request, target, thread, marked, target],
          )

          return [savedNamesSql, derivedNamesSql, peerNamesSql].map((read) =>
            db.query(`SELECT ${heldWaitsSql('?1', read)} AS waits`).get(thread),
          )
        }),
      )

      const awaited = yield* ThreadStore.use((store) => store.awaitedRequests(thread)).pipe(
        Effect.provide(ThreadStore.sqlite(filename)),
      )

      expect({ names, awaited: [...awaited] }).toEqual({
        names: [{ waits: '["Client"]' }, { waits: '["Client"]' }, { waits: '["Client"]' }],
        awaited: [ordinary],
      })
    }),
  ))

test.each([
  ['a missing notification trigger', 'DROP TRIGGER request_waits_track'],
  ['an intact earlier wait index', ''],
])(
  'repairing %s neither restores parked invitations nor keeps stale invitation rows',
  (_, damage) =>
    withCatalog((filename) =>
      Effect.gen(function* () {
        const ordinary = InputId.make('ordinary')
        const unmarked = Struct.omit(sent, ['invitation'])

        const initial = yield* ThreadStore.use((store) =>
          store
            .appendBatch(thread, [
              ...parked,
              { ...unmarked, request: ordinary, notify: true },
              { ...sent, request: InputId.make('invitation:stale') },
              { ...sent, request: InputId.make('marked'), notify: true },
              { ...unmarked, request: InputId.make('invitation:reserved'), notify: true },
            ])
            .pipe(Effect.andThen(store.awaitedRequests(thread))),
        ).pipe(Effect.provide(ThreadStore.sqlite(filename)))

        expect([...initial]).toEqual([ordinary])

        yield* open(filename, (_read, db) =>
          Effect.sync(() => {
            db.exec('DROP TRIGGER IF EXISTS request_waits_insert; ' + damage)

            db.run(
              'INSERT INTO request_waits(thread_id, request, target) VALUES (?, ?, ?), (?, ?, ?)',
              [thread, 'invitation:stale', target, thread, 'marked', target],
            )
          }),
        )

        yield* open(filename, (_read, db) =>
          Effect.sync(() => {
            expect(db.query('SELECT request FROM request_waits').all()).toEqual([
              { request: 'ordinary' },
            ])
          }),
        )
      }),
    ),
)

const earlierTrigger = `CREATE TRIGGER request_waits_track AFTER INSERT ON thread_events
  WHEN CASE WHEN json_valid(NEW.payload) THEN
    CASE json_extract(NEW.payload, '$._tag')
      WHEN 'ThreadRequested' THEN json_extract(NEW.payload, '$.notify')
      WHEN 'InputAccepted' THEN EXISTS (SELECT 1 FROM request_waits WHERE thread_id = NEW.thread_id)
      WHEN 'ThreadNotificationSkipped' THEN EXISTS (SELECT 1 FROM request_waits WHERE thread_id = NEW.thread_id)
    END
  END
  BEGIN
    INSERT OR IGNORE INTO request_waits (thread_id, request, target, title)
      SELECT NEW.thread_id, json_extract(NEW.payload, '$.request'), json_extract(NEW.payload, '$.target'), json_extract(NEW.payload, '$.title')
      WHERE json_extract(NEW.payload, '$._tag') = 'ThreadRequested';
    DELETE FROM request_waits WHERE thread_id = NEW.thread_id AND CASE json_extract(NEW.payload, '$._tag')
      WHEN 'InputAccepted' THEN 'outcome:' || request = json_extract(NEW.payload, '$.inputId')
      WHEN 'ThreadNotificationSkipped' THEN request = json_extract(NEW.payload, '$.request')
    END;
  END`

test('upgrading the intact notification trigger does not revive a wait removed by archive', () =>
  withCatalog((filename) =>
    Effect.gen(function* () {
      const intent = {
        ...Struct.omit(sent, ['invitation']),
        request: InputId.make('old'),
        notify: true,
      }

      yield* ThreadStore.use((store) => store.append(thread, intent)).pipe(
        Effect.provide(ThreadStore.sqlite(filename)),
      )

      yield* open(filename, (_read, db) =>
        Effect.sync(() => {
          db.exec('DROP TRIGGER request_waits_track; DELETE FROM request_waits;')

          db.exec(earlierTrigger)
        }),
      )

      const awaited = yield* ThreadStore.use((store) => store.awaitedRequests(thread)).pipe(
        Effect.provide(ThreadStore.sqlite(filename)),
      )

      expect([...awaited]).toEqual([])
    }),
  ))
