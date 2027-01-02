import { BoardTarget } from '@harness/contracts/board-view'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema, Stream } from 'effect'
import { Query } from 'effect/ui'

import { BoardWatch, WatchedBoard } from '../workspace/services/BoardWatch.ts'

const BoardPage = Schema.Union([WatchedBoard, Schema.TaggedStruct('Ended', {})])

export type BoardPage = typeof BoardPage.Type

const withEnded = (pages: Stream.Stream<WatchedBoard, WorkspaceError>) =>
  Stream.suspend(() => {
    let opened = false

    return Stream.flatMap(pages, (page): Stream.Stream<BoardPage> => {
      if (page._tag === 'Opened') {
        opened = true

        return Stream.succeed(page)
      }

      const unloaded = Stream.succeed(page)

      return opened
        ? Stream.concat(
            Stream.succeed<BoardPage>({ _tag: 'Ended' }),
            Stream.unwrap(Effect.as(Effect.sleep('1 second'), unloaded)),
          )
        : unloaded
    })
  })

export class WatchBoard extends Query.StreamService<WatchBoard>()('workspace/WatchBoard', {
  args: BoardTarget.fields,
  success: Schema.Struct({ target: BoardTarget, page: BoardPage }),
  error: WorkspaceError,
  idleTimeToLive: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      BoardWatch,
      (watch) => (target) => Stream.map(withEnded(watch(target)), (page) => ({ target, page })),
    ),
  )
}
