import {
  coordinationAccessSql,
  coordinationBindings,
} from '@harness/agent-loop/coordination-append'
import { boardName, planBoardName } from '@harness/agent-loop/thread-coordination'
import type {
  CoordinationAccess,
  ThreadCoordination,
} from '@harness/agent-loop/thread-coordination'
import { ToolFailure } from '@harness/agent-loop/tool-registry'
import type { BoardError } from '@harness/contracts/board'
import { Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import type { Rooms } from './rooms.ts'
import type { makeTeamBoard } from './team-board.ts'

type Coordination = ThreadCoordination['Service']

const messages = {
  InvalidInput: 'Pass only the documented planning arguments.',
  Denied:
    'This run cannot plan this team. Do not substitute another group or ask for permission yourself.',
  RoomOff:
    'This group has no active Room. Only the user can turn it on. Leave the group unchanged.',
  Conflict:
    'This request already has a different goal or plan. Keep the approved goal and criteria.',
  Changed:
    'The audience or revision changed. Read the Board again, or wait for a fresh user request before forming a team.',
  Limit: 'The team limit was reached. Do not open another objective to retry.',
  NotFound: 'Task not found. Read the Board again.',
  NotReady: 'This task cannot be replanned now. Read the Board again.',
  InvalidDependency: 'Use tasks from this plan and avoid circular prerequisites.',
  NotOwner: 'This attempt belongs to another member or run.',
  Busy: 'Work is still outstanding. Do not assume it stopped.',
  Unavailable: 'Board access failed. Check the current plan before retrying a change.',
} satisfies Record<BoardError['reason'], string>

const failure = ({ reason }: BoardError) => new ToolFailure({ message: messages[reason] })

const empty = Schema.is(Schema.Record(Schema.String, Schema.Never))

export const coordinationAccess =
  (reader: SqlClient.SqlClient, planning: boolean): Coordination['allowed'] =>
  (source, run) =>
    reader
      .unsafe<{ readonly access: CoordinationAccess }>(
        `SELECT CASE
        WHEN NOT EXISTS (SELECT 1 FROM room_members WHERE thread_id = ?) THEN 'Requests'
        WHEN ? AND EXISTS (
          SELECT 1 FROM board_runs b JOIN board_objectives o ON o.id = b.objective
          JOIN room_members m ON m.room = o.room AND m.thread_id = b.thread_id
          WHERE b.thread_id = ? AND b.run_id = ? AND b.revoked = 0
        ) THEN 'Board'
        ELSE 'Room' END AS access
       WHERE EXISTS (${coordinationAccessSql})`,
        [
          source,
          Number(planning),
          source,
          run,
          ...coordinationBindings({ coordination: { source } }),
        ],
      )
      .pipe(Effect.match({ onFailure: () => false, onSuccess: ([row]) => row?.access ?? false }))

export const boardPlanning = (
  board: Effect.Success<ReturnType<typeof makeTeamBoard>>,
  rooms: Rooms['Service'],
) => {
  const openTeam: NonNullable<Coordination['openTeam']> = (identity, goal) =>
    identity.nested
      ? Effect.fail(new ToolFailure({ message: messages.Denied }))
      : board.openTeam(identity, goal).pipe(
          Effect.tap((reply) => (reply._tag === 'Opened' ? rooms.refresh : Effect.void)),
          Effect.mapError(failure),
        )

  const execute: Coordination['execute'] = (identity, name, args) => {
    if (identity.nested || !(name === planBoardName || (name === boardName && empty(args)))) {
      return Effect.fail(new ToolFailure({ message: messages.InvalidInput }))
    }

    return board.planning(identity, name === planBoardName ? args : undefined).pipe(
      Effect.map((result) => JSON.stringify(result)),
      Effect.mapError(failure),
    )
  }

  return { openTeam, execute }
}
