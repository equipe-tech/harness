import type { BoardFrame, BoardTarget } from '@harness/contracts/board-view'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Context, Effect, Layer, Stream } from 'effect'
import type { Schedule } from 'effect'

import type { OpenWatch } from './WorkspaceClient.ts'

type Opened = Extract<BoardFrame, { _tag: 'Opened' }>

type WatchedBoard = BoardFrame | (Opened & { readonly reconnecting: true })

export class BoardWatch extends Context.Service<
  BoardWatch,
  (target: BoardTarget) => Stream.Stream<WatchedBoard, WorkspaceError>
>()('web/BoardWatch') {}

const lost = () => new WorkspaceError({ reason: 'Unavailable' })

const answers = ({ room, task }: BoardTarget, page: Opened) =>
  page.room === room && page.detail?.id === task

export const boardWatch = (
  open: OpenWatch,
  watchRetry: Schedule.Schedule<unknown, WorkspaceError>,
  unknownRequest: (defect: unknown) => boolean,
) =>
  Layer.succeed(BoardWatch, (target) =>
    Stream.suspend(() => {
      let held: Opened | undefined

      return open((client, headers) =>
        client.WatchBoard(target, { headers, streamBufferSize: 0 }),
      ).pipe(
        Stream.catchDefect((defect) =>
          Stream.fail(
            unknownRequest(defect) ? new WorkspaceError({ reason: 'ServerOutdated' }) : lost(),
          ),
        ),
        Stream.mapEffect((frame) => {
          if (frame._tag === 'Opened') {
            if (!answers(target, frame)) {
              return Effect.fail(lost())
            }

            held = frame
          }

          return Effect.succeed<WatchedBoard>(frame)
        }),
        Stream.concat(Stream.fail(lost())),
        Stream.takeUntil(({ _tag }) => _tag === 'Off'),
        Stream.catch((error) => {
          const page = held

          held = undefined

          return error.reason === 'Unavailable' && page
            ? Stream.succeed<WatchedBoard>({ ...page, reconnecting: true }).pipe(
                Stream.concat(Stream.fail(error)),
              )
            : Stream.fail(error)
        }),
        Stream.retry(watchRetry),
      )
    }),
  )
