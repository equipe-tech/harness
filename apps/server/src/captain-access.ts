import { ToolFailure } from '@harness/agent-loop/tool-registry'
import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { SavedThread, ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option } from 'effect'

import { storedThread } from './thread-attempt.ts'
import { unavailable } from './workspace-unavailable.ts'

export const hasCaptainRole = ({ captain, sideChat }: SavedThread) =>
  Boolean(captain ?? sideChat?.captain)

export const captainCheck = (database: string, id: ThreadId) =>
  storedThread(database, id).pipe(
    Effect.map((thread) => Option.exists(thread, hasCaptainRole)),
    Effect.mapError(() => new ToolFailure({ message: 'Could not verify check watch access.' })),
  )

export const ensureCaptainIdle = (catalog: ThreadCatalog['Service'], id: ThreadId) =>
  catalog.captainWork
    .ensureIdle(id)
    .pipe(Effect.mapError((error) => (error instanceof WorkspaceError ? error : unavailable())))
