import type { CaptainRole, CaptainWork } from '@harness/contracts/captain'
import type { ThreadSummary, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Function, Option } from 'effect'
import { AsyncResult } from 'effect/reactivity'

import type { CaptainBinding } from './new-chat-draft.ts'

export type CaptainWorkResult = AsyncResult.AsyncResult<ReadonlyArray<CaptainWork>, WorkspaceError>

export const captainLabel: Record<CaptainRole, string> = {
  Appointed: 'Captain',
  Former: 'Former captain',
}

export const hasCaptainRole = (thread: Pick<ThreadSummary, 'captain'> | undefined) =>
  thread?.captain !== undefined

export const projectCaptains = Function.memoize(
  (threads: ReadonlyArray<ThreadSummary>): ReadonlyMap<string, ThreadSummary> =>
    new Map(
      threads.flatMap((thread) =>
        thread.captain === 'Appointed' && thread.archivedAt === undefined
          ? [[thread.project, thread]]
          : [],
      ),
    ),
)

export const knownWork = (work: CaptainWorkResult) => Option.getOrUndefined(AsyncResult.value(work))

export const hasOpenWork = (work: CaptainWorkResult) => (knownWork(work)?.length ?? 0) > 0

export const captainBinding = (
  threads: ReadonlyArray<ThreadSummary> | undefined,
  project: string,
): CaptainBinding => {
  const captain = threads && projectCaptains(threads).get(project)

  return captain === undefined ? {} : { replaces: captain.id }
}
