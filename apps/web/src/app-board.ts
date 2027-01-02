import { Effect } from 'effect'
import { Command, Component } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { watchedBoard } from './app-room-queries.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import type { pickedThread } from './app-thread-navigation.ts'
import { WatchBoard } from './queries/WatchBoard.ts'
import { finishedList } from './workspace/board-rows.ts'
import { boardChoice, boardState } from './workspace/board-state.ts'
import { ReadFinishedTasks } from './workspace/room-commands.ts'
import { roomKey } from './workspace/room-panel.ts'
import type { BoardChoice, BoardScope } from './workspace/room-panel.ts'

type Update = Parameters<typeof pickedThread>[0]

export const ReopenBoard = Command.make(
  'workspace/ReopenBoard',
  { args: WatchBoard.args.fields },
  (target) => WatchBoard.invalidate(target).pipe(Effect.as(Component.noop)),
)

const onScreen = ($: Update, { key, room }: BoardScope) => {
  const target = watchedBoard($)

  return target && roomKey(target) === key && target.room === room ? target : undefined
}

const chosen = ($: Update, choice: BoardChoice) =>
  $.evolve({ rooms: (rooms: AppModel['rooms']) => ({ ...rooms, board: choice }) })

const loadingOlder = ($: Update, scope: BoardScope, before: number) => {
  const choice = boardChoice($.model.rooms.board, scope)

  return choice.loading === 'Loading' && choice.older?.before === before ? choice : undefined
}

export const boardUpdates = {
  ToggledBoardTask: AppDef.update('ToggledBoardTask', ($, { task, ...scope }) => {
    const choice = boardChoice($.model.rooms.board, scope)

    return onScreen($, scope)
      ? chosen($, { ...choice, task: choice.task === task ? null : task })
      : $.model
  }),
  ToggledFinishedTasks: AppDef.update('ToggledFinishedTasks', ($, scope) => {
    const choice = boardChoice($.model.rooms.board, scope)

    return onScreen($, scope) ? chosen($, { ...choice, finished: !choice.finished }) : $.model
  }),
  RequestedOlderTasks: AppDef.update('RequestedOlderTasks', ($, { before, ...scope }) => {
    const target = onScreen($, scope)
    const choice = boardChoice($.model.rooms.board, scope)
    const state = target && boardState(target, $.queries.board)

    if (!target || state?._tag !== 'Opened' || choice.loading === 'Loading') {
      return $.model
    }

    const older = finishedList(state.page.finished, choice.older)

    if (older.before !== before) {
      return $.model
    }

    const { task: _task, ...reader } = target

    return chosen($, { ...choice, older, loading: 'Loading' }).run(
      ReadFinishedTasks.make({ ...reader, before }).pipe(
        Command.match({
          onSuccess: (page) => AppMessage.LoadedOlderTasks({ ...scope, before, page }),
          onFailure: () => AppMessage.FailedOlderTasks({ ...scope, before }),
        }),
      ),
    )
  }),
  LoadedOlderTasks: AppDef.update('LoadedOlderTasks', ($, { before, page, ...scope }) => {
    const choice = loadingOlder($, scope, before)

    return choice
      ? chosen($, {
          ...choice,
          loading: 'Idle',
          older: { ...page, tasks: [...(choice.older?.tasks ?? []), ...page.tasks] },
        })
      : $.model
  }),
  FailedOlderTasks: AppDef.update('FailedOlderTasks', ($, { before, ...scope }) => {
    const choice = loadingOlder($, scope, before)

    return choice ? chosen($, { ...choice, loading: 'Failed' }) : $.model
  }),
  RetriedBoard: AppDef.update('RetriedBoard', ($, scope) => {
    const target = onScreen($, scope)

    return target ? $.run(ReopenBoard.make(target)) : $.model
  }),
}
