import { BoardTask } from '@harness/contracts/board'
import type { BoardTaskId, ObjectiveId } from '@harness/contracts/board'
import { blockedReasonLimit, BoardFrame, finishedPageSize } from '@harness/contracts/board-view'
import type {
  BoardStop,
  BoardTarget,
  BoardTaskRow,
  FinishedTasks,
  ReadFinishedTasks,
} from '@harness/contracts/board-view'
import type { ThreadId } from '@harness/contracts/ids'
import { RoomError } from '@harness/contracts/room'
import { Effect, Schema } from 'effect'
import type { SqlClient, Statement } from 'effect/sql'

import { boardAttention, boardReaders } from './board-channels.ts'
import { reviewState } from './board-review.ts'
import { stoppedTasks } from './board-stopped-tasks.ts'
import { heldAttempt, readyBoardTasks, reviewedTask } from './board-tasks.ts'
import { clippedExcerpt } from './clipped-text.ts'

type Sql = SqlClient.SqlClient

const decodeTasks = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      task: Schema.fromJsonString(BoardTask),
      finished: Schema.NullOr(Schema.Natural),
    }),
  ),
)

const readTasks = (sql: Sql, objective: ObjectiveId, selection: Statement.Fragment) =>
  Effect.flatMap(
    sql`SELECT body AS task, finished FROM board_tasks WHERE objective=${objective} AND ${selection}`,
    decodeTasks,
  )

const openTasks = (sql: Sql, objective: ObjectiveId) =>
  Effect.map(readTasks(sql, objective, sql`finished IS NULL ORDER BY position`), (rows) =>
    rows.map(({ task }) => task),
  )

const tasksById = (sql: Sql, objective: ObjectiveId, ids: ReadonlyArray<BoardTaskId>) =>
  ids.length
    ? Effect.map(readTasks(sql, objective, sql`id IN ${sql.in(ids)}`), (rows) =>
        rows.map(({ task }) => task),
      )
    : Effect.succeed([])

type Marks = {
  readonly ready: ReadonlySet<BoardTaskId>
  readonly stopped: ReadonlyMap<BoardTaskId, BoardStop>
}

const unmarked: Marks = { ready: new Set(), stopped: new Map() }

const stateOf = (state: BoardTask['state']): BoardTaskRow['state'] => {
  if (state._tag === 'Blocked') {
    const { _tag, member, reason } = state

    return { _tag, member, reason: clippedExcerpt(reason, blockedReasonLimit) }
  }

  return 'member' in state ? { _tag: state._tag, member: state.member } : { _tag: state._tag }
}

const rowOf = ({ id, author, title, guaranteed, state }: BoardTask, marks: Marks): BoardTaskRow => {
  const stopped = marks.stopped.get(id)

  return {
    id,
    author,
    title,
    ready: marks.ready.has(id),
    ...(stopped && { stopped }),
    ...(guaranteed && { guaranteed }),
    state: stateOf(state),
  }
}

const finishedTasks = Effect.fnUntraced(function* (
  sql: Sql,
  objective: ObjectiveId,
  before?: number,
): Effect.fn.Return<FinishedTasks, Effect.Error<ReturnType<typeof readTasks>>> {
  const rows = yield* readTasks(
    sql,
    objective,
    sql`finished IS NOT NULL ${before === undefined ? sql`` : sql`AND finished<${before}`}
      ORDER BY finished DESC LIMIT ${finishedPageSize + 1}`,
  )

  const page = rows.slice(0, finishedPageSize)
  const last = page.at(-1)?.finished

  return {
    tasks: page.map(({ task }) => rowOf(task, unmarked)),
    ...(rows.length > page.length && typeof last === 'number' && { before: last }),
  }
})

const outcomeOf = ({ state }: BoardTask) => {
  if ('reason' in state) {
    return { outcome: { reason: state.reason } }
  }

  return state._tag === 'Completed'
    ? { outcome: { result: state.result, evidence: state.evidence } }
    : {}
}

const detailOf = (task: BoardTask, known: ReadonlyMap<BoardTaskId, BoardTask>, marks: Marks) => {
  const { expected, needs, lastEdit, lastResolution } = task

  return {
    ...rowOf(task, marks),
    expected,
    needs: needs.flatMap((id) => {
      const need = known.get(id)

      return need ? [{ id, title: need.title, state: need.state._tag }] : []
    }),
    ...(lastEdit && { lastEdit }),
    ...(lastResolution && { lastResolution }),
    ...outcomeOf(task),
  }
}

type Board = {
  readonly objective: ObjectiveId
  readonly revision: number
  readonly origin: ThreadId
  readonly title: string
  readonly criteria: string | null
  readonly reviewer: ThreadId | null
  readonly version: number | null
  readonly sealed: number | null
}

const readableBoard = (
  sql: Sql,
  { project, group, room, member }: Pick<BoardTarget, 'project' | 'group' | 'room' | 'member'>,
) =>
  Effect.map(
    sql<Board>`
      SELECT o.id AS objective, o.revision, o.origin, COALESCE(
        (SELECT origin.title FROM threads origin JOIN room_members present
          ON present.thread_id=origin.id AND present.room=b.room WHERE origin.id=o.origin),
        json_extract(t.thread_group, '$.name')
      ) AS title, a.criteria, a.reviewer, a.generation + a.changes AS version, a.sealed_revision AS sealed
      FROM (SELECT b.room AS reading, t.id AS reader ${boardReaders(sql)}
        AND b.room=${room} AND b.project=${project} AND b.group_id=${group} AND t.id=${member})
      JOIN team_boards b ON b.room=reading JOIN threads t ON t.id=reader
      JOIN board_objectives o ON o.room=b.room
      LEFT JOIN board_reviewers a ON a.objective=o.id
    `,
    ([board]) => board,
  )

const guaranteeOf = Effect.fnUntraced(function* (sql: Sql, board: Board) {
  if (board.criteria === null) {
    return {}
  }

  const counted = yield* readTasks(sql, board.objective, sql`json_extract(body, '$.guaranteed')=1`)

  const review = reviewState(board, reviewedTask(counted.map(({ task }) => task)))

  return review
    ? {
        guarantee: {
          criteria: review.criteria,
          reviewer: review.reviewer,
          status: review.status,
        },
      }
    : {}
})

const opened = Schema.decodeUnknownEffect(BoardFrame.cases.Opened, { onExcessProperty: 'error' })
const off = { _tag: 'Off' } as const

export const boardView = Effect.fnUntraced(function* (sql: Sql, request: BoardTarget) {
  const board = yield* readableBoard(sql, request)

  if (!board) {
    return off
  }

  const { objective, origin, revision, title } = board
  const open = yield* openTasks(sql, objective)
  const selected = request.task ? yield* tasksById(sql, objective, [request.task]) : []

  if (request.task && !selected.length) {
    return off
  }

  const needed = new Set([...open, ...selected].flatMap(({ needs }) => needs))
  const needs = yield* tasksById(sql, objective, [...needed])
  const known = new Map([...needs, ...open].map((task) => [task.id, task]))

  const marks: Marks = {
    ready: new Set(readyBoardTasks([...known.values()])),
    stopped: yield* stoppedTasks(sql, [objective]),
  }

  const owners = open.flatMap((task) => {
    const held = heldAttempt(task)

    return held ? [{ owner: held.member, stopped: marks.stopped.get(task.id) }] : []
  })

  const unreviewed = board.criteria !== null && board.reviewer === null && board.sealed === null

  return yield* opened({
    _tag: 'Opened',
    room: request.room,
    revision,
    title,
    origin,
    open: open.map((task) => rowOf(task, marks)),
    finished: yield* finishedTasks(sql, objective),
    attention: boardAttention(unreviewed, owners),
    ...(yield* guaranteeOf(sql, board)),
    ...(selected[0] && { detail: detailOf(selected[0], known, marks) }),
  })
})

export const readFinishedTasks = Effect.fnUntraced(function* (
  sql: Sql,
  { before, ...target }: ReadFinishedTasks,
) {
  const board = yield* readableBoard(sql, target)

  return board
    ? yield* finishedTasks(sql, board.objective, before)
    : yield* new RoomError({ reason: 'NotMember' })
})
