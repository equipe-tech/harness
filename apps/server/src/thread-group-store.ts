import { makeCoordination } from '@harness/thread-runtime/coordination'
import { Context, Layer } from 'effect'

import { readOnly } from './workspace-unavailable.ts'

export class ThreadGroupStore extends Context.Service<
  ThreadGroupStore,
  Pick<ReturnType<typeof makeCoordination>, 'group' | 'place'>
>()('@harness/server/ThreadGroupStore') {
  static readonly sqlite = (database: string) =>
    Layer.succeed(ThreadGroupStore, makeCoordination(database))

  static readonly readOnly = Layer.succeed(ThreadGroupStore, {
    group: readOnly,
    place: readOnly,
  })
}
