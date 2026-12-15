import { basename } from 'node:path'

import { ThreadId } from '@harness/contracts/ids'
import { CreateThread, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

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
  archivedAt: Schema.NullOr(Schema.Natural),
  pinnedAt: Schema.NullOr(Schema.Natural),
})

export const ThreadStart = Schema.Struct({
  id: ThreadId,
  request: Schema.fromJsonString(CreateThread),
  startedAt: Schema.Natural,
  revision: Schema.Natural,
  failure: Schema.NullOr(WorkspaceError.fields.reason),
  projectName: ThreadRow.fields.projectName,
})

const summaryFields = (
  sources: MeterSources,
  row: Pick<typeof ThreadRow.Type, 'id' | 'project' | 'projectName' | 'model' | 'title'>,
) => ({
  id: row.id,
  project: row.project,
  projectName: row.projectName ?? (basename(row.project) || row.project),
  provider: modelProvider(sources, row.model),
  title: row.title?.trim().split('\n', 1)[0]?.slice(0, 120) || 'Untitled thread',
})

export const startingSummary = (
  sources: MeterSources,
  { id, request, projectName, failure, startedAt }: typeof ThreadStart.Type,
): ThreadSummary => ({
  ...summaryFields(sources, { id, projectName, ...request, title: request.text }),
  starting: true,
  alert: null,
  status: failure === null ? 'Running' : 'Failed',
  lastActivityAt: startedAt,
})

export type SummaryStatus = Required<Pick<ThreadDetail, 'status' | 'runStartedAt' | 'alert'>>

export const toSummary = (
  sources: MeterSources,
  row: typeof ThreadRow.Type & Pick<ThreadSummary, 'lastActivityAt'>,
  { status, runStartedAt, alert }: SummaryStatus,
): ThreadSummary => ({
  ...summaryFields(sources, row),
  status,
  alert: row.coordinator === null && row.archivedAt === null ? alert : null,
  lastActivityAt: row.lastActivityAt,
  ...(runStartedAt !== null && { runStartedAt }),
  ...(row.coordinator !== null && { coordinator: row.coordinator }),
  ...(row.archivedAt !== null && { archivedAt: row.archivedAt }),
  ...(row.pinnedAt !== null && { pinnedAt: row.pinnedAt }),
})
