import { readThreadStatus } from '@harness/agent-loop/thread-status'
import type { TeamPlanning } from '@harness/agent-loop/thread-status'
import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { CreateThread, ThreadSessionState } from '@harness/contracts/workspace-rpc'
import { Effect, Option } from 'effect'

import type { MeterSources } from './workspace-meters.ts'
import { decodeLifecycle, toEvent } from './workspace-snapshot.ts'
import type { workspaceThreadRows } from './workspace-thread-rows.ts'
import { rowSideChat } from './workspace-thread-summary.ts'
import { unavailable } from './workspace-unavailable.ts'

export const sessionSettings = (
  sources: MeterSources,
  { model, thinking, speed }: Pick<CreateThread, 'model' | 'thinking' | 'speed'>,
) => ({
  model,
  imageInput: sources.models.some(({ id, imageInput }) => id === model && imageInput),
  thinking,
  speed,
})

export const threadSessionReader = (
  sources: MeterSources,
  threads: Effect.Success<ReturnType<typeof workspaceThreadRows>>,
  planning: TeamPlanning,
) =>
  Effect.fnUntraced(function* ({ id }: { readonly id: ThreadId }) {
    const result = yield* threads.session(id)

    if (result.start !== undefined) {
      return { id, sequence: 0, ...sessionSettings(sources, result.start.request) }
    }

    if (Option.isNone(result.row)) {
      return yield* new WorkspaceError({ reason: 'NotFound' })
    }

    const row = result.row.value
    const events = yield* decodeLifecycle(row.runEvents).pipe(Effect.mapError(unavailable))

    const { runId, pendingQuestion, alert } = yield* readThreadStatus(
      id,
      events.map(toEvent),
      planning,
      0,
      false,
    )

    return {
      id,
      cwd: row.cwd,
      sequence: row.sequence,
      ...sessionSettings(sources, row),
      ...(row.coordinator !== null && { coordinator: row.coordinator }),
      ...rowSideChat(row),
      ...(runId !== undefined && { runId }),
      ...(pendingQuestion !== undefined && { pendingQuestion, alert }),
    } satisfies ThreadSessionState
  })
