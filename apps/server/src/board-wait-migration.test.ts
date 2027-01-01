import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { ResponseId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { dispatched, reviewer } from './board-dispatch.fixture.ts'
import { installBoardSchema } from './board-schema.ts'
import { parkReady } from './board-wake-dispatch.fixture.ts'
import { reply, run, tagged } from './scenario.test-utils.ts'
import { completed, conversation, requestServer, runsEnded } from './thread-requests.fixture.ts'

const legacyWaits = (database: string) => {
  using legacy = new Database(database)

  legacy.exec(`
    PRAGMA foreign_keys=ON;
    BEGIN;
    CREATE TEMP TABLE waits AS
      SELECT operation,thread_id,run_id,tool_call_id,objective,until,task,attempt,sequence,request,takeover,settled,state
      FROM board_waits;
    CREATE TEMP TABLE signals AS SELECT * FROM board_signals;
    DROP VIEW board_pending_reviews;
    DELETE FROM board_reviewers;
    DROP TABLE board_signals;
    DROP TABLE board_waits;
    CREATE TABLE IF NOT EXISTS board_waits (
      operation TEXT PRIMARY KEY NOT NULL,
      thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      tool_call_id TEXT NOT NULL,
      objective TEXT NOT NULL REFERENCES board_objectives(id),
      until TEXT NOT NULL CHECK (until IN ('Ready','Help')),
      task TEXT,
      attempt TEXT,
      sequence INTEGER NOT NULL CHECK (sequence>0),
      request TEXT,
      takeover TEXT,
      settled INTEGER NOT NULL DEFAULT 0 CHECK (settled IN (0,1)),
      state TEXT NOT NULL CHECK (state IN ('Waiting','Consumed','Cancelled')),
      UNIQUE(thread_id, sequence)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS board_signals (
      objective TEXT NOT NULL REFERENCES board_objectives(id),
      revision INTEGER NOT NULL,
      thread_id TEXT NOT NULL,
      task TEXT NOT NULL REFERENCES board_tasks(id),
      kind TEXT NOT NULL CHECK (kind IN ('Ready','Block','Resolution','Complete')),
      actor TEXT NOT NULL,
      operation TEXT REFERENCES board_waits(operation),
      state TEXT NOT NULL CHECK (state IN ('Pending','Blocked','Consumed')),
      PRIMARY KEY (objective,revision,thread_id,task,kind)
    ) STRICT, WITHOUT ROWID;
    INSERT INTO board_waits SELECT * FROM waits;
    INSERT INTO board_signals SELECT * FROM signals;
    COMMIT;
  `)
}

const parked = Effect.gen(function* () {
  const team = yield* dispatched

  const { target, source, store, receipt, accepted, board, asSource, asTarget, plan, objective } =
    team

  yield* store.appendBatch(target, [receipt, accepted])

  const peer = (name: string) => ({ ...team.review(name), runId: reviewer })

  const create = (revision: number) =>
    asSource(
      board.mutate(plan('create-' + revision), {
        objective,
        revision,
        action: { _tag: 'Create', title: 'Verify build', expected: 'Report', needs: [] },
      }),
    )

  yield* create(2)

  const claim = yield* asTarget(
    board.mutate(peer('claim'), { objective, revision: 3, action: { _tag: 'Claim' } }),
  )

  const task = yield* Effect.fromNullishOr(claim.task)
  const attempt = yield* Effect.fromNullishOr(claim.attempt)

  yield* asTarget(
    board.mutate(peer('block'), {
      objective,
      revision: 4,
      action: { _tag: 'Block', task, attempt, reason: 'Missing input' },
    }),
  )

  const ready = peer('ready')

  yield* asTarget(parkReady(team, ready))

  const next = yield* create(5)

  expect(yield* asTarget(board.resumeBoard(ready))).toBe(true)

  const help = plan('help')
  const { runId, toolCallId } = help
  const responseId = ResponseId.make('waiting')
  const condition = { until: 'Help' } as const

  yield* store.append(source, {
    _tag: 'ItemCompleted',
    runId,
    responseId,
    item: { _tag: 'ToolCall', toolCallId, name: 'wait_board', arguments: condition },
  })

  yield* asSource(
    board.parkBoard(help, condition, {
      _tag: 'ResponseEnded',
      runId,
      responseId,
      decision: 'Continue',
      model: 'stub',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      promptCharacters: 0,
    }),
  )

  return { ...team, task, next: next.task, ready, help }
})

test('two Board opens preserve a legacy pending Help signal and recover the exact paid Ready result once', () =>
  run(
    Effect.gen(function* () {
      const {
        sql,
        store,
        database,
        directory,
        source,
        target,
        ready,
        help,
        task,
        next,
        room,
        saved,
      } = yield* parked

      legacyWaits(database)

      const charges = sql`SELECT * FROM room_wakes WHERE thread_id=${target}`
      const paid = yield* charges
      const before = yield* store.read(target)
      const marker = yield* Effect.fromNullishOr(tagged(before, 'ToolCallStarted')[0])
      const result = yield* Effect.fromNullishOr(tagged(before, 'ToolCallFinished')[0])

      const receipt = yield* Effect.fromNullishOr(
        result.outcome._tag === 'Completed' ? result.outcome.content : undefined,
      )

      expect(marker).toMatchObject({
        runId: ready.runId,
        toolCallId: ready.toolCallId,
        boardWait: { until: 'Ready' },
      })

      expect(paid).toMatchObject([
        { room, author: source, id: -marker.sequence, sequence: 6, counted: 1, cause: 'Board' },
      ])

      yield* installBoardSchema(sql)

      expect(
        yield* sql`
          SELECT w.thread_id,w.run_id,w.tool_call_id,w.until,w.generation,w.request,
            w.state,w.settled,s.task,s.revision,s.state
          FROM board_waits w JOIN board_signals s USING(operation)
          ORDER BY w.until
        `.values,
      ).toEqual([
        [source, help.runId, help.toolCallId, 'Help', null, null, 'Waiting', 0, task, 5, 'Pending'],
        [
          target,
          ready.runId,
          ready.toolCallId,
          'Ready',
          null,
          saved.inputId,
          'Consumed',
          0,
          next,
          6,
          'Consumed',
        ],
      ])

      const provider = conversation(
        new Map([
          [source, [reply('Helping.')]],
          [target, [reply('Ready.')]],
        ]),
      )

      const server = yield* requestServer(
        database,
        directory,
        provider,
        undefined,
        undefined,
        undefined,
        {
          teamPlanning: true,
        },
      )

      const helped = yield* runsEnded(server, source, 1)
      const recovered = yield* runsEnded(server, target, 1)

      expect(tagged(helped, 'ToolCallStarted')).toMatchObject([
        { runId: help.runId, toolCallId: help.toolCallId, boardWait: { until: 'Help' } },
      ])

      expect(tagged(helped, 'ToolCallFinished')).toMatchObject([
        { runId: help.runId, toolCallId: help.toolCallId, outcome: { _tag: 'Completed' } },
      ])

      expect(tagged(recovered, 'ToolCallStarted')).toEqual([marker])
      expect(tagged(recovered, 'ToolCallFinished')).toEqual([result])
      expect(provider.requests).toHaveLength(2)

      const request = yield* Effect.fromNullishOr(
        provider.requests.find((r) => r.threadId === target),
      )

      const listener = yield* Effect.fromNullishOr(
        provider.requests.find((r) => r.threadId === source),
      )

      expect(request.runId).toBe(ready.runId)
      expect(completed(request, ready.toolCallId)).toBe(receipt)
      expect(listener.runId).toBe(help.runId)
      expect(completed(listener, help.toolCallId)).toContain('"until":"Help"')
      expect(yield* charges).toEqual(paid)

      expect(
        yield* sql`SELECT sequence,author,counted FROM room_wakes WHERE thread_id=${source}`.values,
      ).toEqual([[5, target, 1]])

      expect(yield* sql`PRAGMA foreign_key_check`).toEqual([])
    }),
  ))
