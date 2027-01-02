import { basename } from 'node:path'

import { WaitNames } from '@harness/agent-loop/background-waits'
import { ThreadGroup } from '@harness/contracts/coordination'
import { ThreadId } from '@harness/contracts/ids'
import { SideChatAccess } from '@harness/contracts/side-chat'
import type { SideChat } from '@harness/contracts/side-chat'
import { ThreadLifecycle } from '@harness/contracts/thread-lifecycle'
import { CreateThread, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { threadSummaryTitle } from '@harness/contracts/workspace-sync'
import { Schema } from 'effect'

import { isWorkerRow } from './worker-row.ts'
import { modelProvider } from './workspace-meters.ts'
import type { MeterSources } from './workspace-meters.ts'

export const ThreadRow = Schema.Struct({
  id: ThreadId,
  cwd: Schema.NonEmptyString,
  project: Schema.NonEmptyString,
  projectName: Schema.NullOr(Schema.NonEmptyString),
  model: Schema.NonEmptyString,
  thinking: Schema.NonEmptyString,
  title: Schema.NullOr(Schema.String),
  readSequence: Schema.Natural,
  coordinator: Schema.NullOr(ThreadId),
  sideAccess: Schema.optionalKey(Schema.NullOr(SideChatAccess)),
  sideFinishedAt: Schema.optionalKey(Schema.NullOr(Schema.Natural)),
  archivedAt: Schema.NullOr(Schema.Natural),
  pinnedAt: Schema.NullOr(Schema.Natural),
  threadGroup: Schema.optionalKey(Schema.NullOr(Schema.fromJsonString(ThreadGroup))),
  lifecycle: Schema.NullOr(Schema.fromJsonString(ThreadLifecycle)),
  position: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  waits: Schema.optionalKey(Schema.NullOr(WaitNames)),
  heldRoomWait: Schema.optionalKey(Schema.NullOr(Schema.BooleanFromBit)),
})

export const ThreadStart = Schema.Struct({
  id: ThreadId,
  request: Schema.fromJsonString(CreateThread),
  startedAt: Schema.Natural,
  revision: Schema.Natural,
  failure: Schema.NullOr(WorkspaceError.fields.reason),
  projectName: ThreadRow.fields.projectName,
  threadGroup: ThreadRow.fields.threadGroup,
})

const summaryFields = (
  sources: MeterSources,
  row: Pick<typeof ThreadRow.Type, 'id' | 'project' | 'projectName' | 'model'>,
  title: string,
) => ({
  id: row.id,
  project: row.project,
  projectName: row.projectName ?? (basename(row.project) || row.project),
  provider: modelProvider(sources, row.model),
  title,
})

export const threadStartup = ({
  request,
  revision,
  failure,
}: typeof ThreadStart.Type): NonNullable<ThreadDetail['startup']> => ({
  request,
  revision,
  ...(failure !== null && { failure }),
})

export const startingSummary = (
  sources: MeterSources,
  { id, request, projectName, threadGroup, failure, startedAt }: typeof ThreadStart.Type,
): ThreadSummary => ({
  ...summaryFields(sources, { id, projectName, ...request }, threadSummaryTitle(request.text)),
  starting: true,
  lifecycleSequence: 0,
  alert: null,
  status: failure === null ? 'Running' : 'Failed',
  lastActivityAt: startedAt,
  position: startedAt,
  ...(threadGroup && { group: threadGroup }),
})

export type SummaryStatus = Required<Pick<ThreadDetail, 'status' | 'runStartedAt' | 'alert'>> &
  Pick<ThreadDetail, 'waitingFor'>

type SummaryRow = typeof ThreadRow.Type &
  Pick<ThreadSummary, 'lastActivityAt'> & {
    readonly lifecycleSequence: number
  }

const summaryAlert = (row: SummaryRow, alert: SummaryStatus['alert']) =>
  !isWorkerRow(row) && row.archivedAt === null
    ? {
        alert,
        ...(alert?.kind === 'Failed' && { unseenFailure: alert.sequence > row.readSequence }),
      }
    : { alert: null }

export const rowSideChat = ({
  sideAccess,
  sideFinishedAt,
}: Pick<typeof ThreadRow.Type, 'sideAccess' | 'sideFinishedAt'>): {
  readonly sideChat?: SideChat
} =>
  sideAccess
    ? {
        sideChat: {
          access: sideAccess,
          ...(typeof sideFinishedAt === 'number' && { finishedAt: sideFinishedAt }),
        },
      }
    : {}

export const rowInheritance = ({
  coordinator,
  inheritedFrom,
  forkTitle,
}: {
  readonly coordinator: ThreadId | null
  readonly inheritedFrom: ThreadId | null
  readonly forkTitle: string | null
}): Pick<ThreadDetail, 'inherited'> =>
  coordinator === null && inheritedFrom !== null
    ? { inherited: { thread: inheritedFrom, ...(forkTitle !== null && { forked: true }) } }
    : {}

const summaryPlace = ({ pinnedAt, position }: SummaryRow) => ({
  ...(pinnedAt !== null && { pinnedAt }),
  ...(typeof position === 'number' && { position }),
})

export const toProjectedSummary = (
  sources: MeterSources,
  row: SummaryRow,
  { status, runStartedAt, alert, waitingFor }: SummaryStatus,
  derivedTitle: string | null = null,
): ThreadSummary => ({
  ...summaryFields(sources, row, row.title ?? threadSummaryTitle(derivedTitle)),
  status,
  ...(waitingFor && { waitingFor, ...(row.heldRoomWait && { listening: true as const }) }),
  ...summaryAlert(row, alert),
  lastActivityAt: row.lastActivityAt,
  ...(runStartedAt !== null && { runStartedAt }),
  ...(row.coordinator !== null && { coordinator: row.coordinator }),
  ...rowSideChat(row),
  ...(row.archivedAt !== null && { archivedAt: row.archivedAt }),
  ...summaryPlace(row),
  ...(row.threadGroup && { group: row.threadGroup }),
  ...(row.lifecycle !== null && { lifecycle: row.lifecycle }),
  lifecycleSequence: row.lifecycleSequence,
})

export const toSummary = (sources: MeterSources, row: SummaryRow, status: SummaryStatus) =>
  toProjectedSummary(sources, { ...row, title: threadSummaryTitle(row.title) }, status)
