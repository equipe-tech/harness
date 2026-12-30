import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadBoard } from '@harness/contracts/thread-board'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Context } from 'effect'
import type { Stream } from 'effect'

export class BoardWatch extends Context.Service<
  BoardWatch,
  (id: ThreadId) => Stream.Stream<ThreadBoard, WorkspaceError>
>()('web/BoardWatch') {}
