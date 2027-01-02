import { BoardFrame } from '@harness/contracts/board-view'
import type { BoardTarget } from '@harness/contracts/board-view'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Context, Layer, Schema, Stream } from 'effect'

import { resumedWatch } from './resumed-watch.ts'
import type { OpenWatch } from './WorkspaceClient.ts'

const { Off, Opened } = BoardFrame.cases

const WatchedPage = Schema.Struct({
  ...Opened.fields,
  reconnecting: Schema.optionalKey(Schema.Literal(true)),
})

export const WatchedBoard = Schema.Union([Off, WatchedPage])

export type WatchedBoard = typeof WatchedBoard.Type

export type OpenedBoard = typeof WatchedPage.Type

export class BoardWatch extends Context.Service<
  BoardWatch,
  (target: BoardTarget) => Stream.Stream<WatchedBoard, WorkspaceError>
>()('web/BoardWatch') {}

const answers = ({ room, task }: BoardTarget, page: OpenedBoard) =>
  page.room === room && page.detail?.id === task

export const boardWatch = (open: OpenWatch) =>
  Layer.succeed(BoardWatch, (target) =>
    resumedWatch<BoardFrame, WatchedBoard>(
      open((client, headers) => client.WatchBoard(target, { headers, streamBufferSize: 0 })),
      (_, frame) => (frame._tag === 'Off' || answers(target, frame) ? frame : undefined),
    ).pipe(Stream.takeUntil(({ _tag }) => _tag === 'Off')),
  )
