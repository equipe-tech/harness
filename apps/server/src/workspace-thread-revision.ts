import type { Quota } from '@harness/contracts/provider-quota'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import type { QuotaCheck } from './idle-thread-meters.ts'
import { ThreadRow } from './workspace-thread-summary.ts'

export const SavedRevision = Schema.Struct({
  resume: Schema.optionalKey(Schema.NullOr(Schema.String)),
  changesRevision: Schema.optionalKey(Schema.NullOr(Schema.Natural)),
  waits: Schema.optionalKey(Schema.NullOr(Schema.String)),
  coordinator: Schema.optionalKey(ThreadRow.fields.coordinator),
  sideAccess: ThreadRow.fields.sideAccess,
  sideFinishedAt: ThreadRow.fields.sideFinishedAt,
  sequence: Schema.Natural,
  readSequence: Schema.Natural,
  model: Schema.NullOr(Schema.String),
  thinking: Schema.NullOr(Schema.String),
  speed: Schema.NullOr(Schema.String),
  account: Schema.NullOr(Schema.String),
  archivedAt: Schema.NullOr(Schema.Natural),
  savedTitle: Schema.NullOr(Schema.String),
  pinnedAt: Schema.NullOr(Schema.Natural),
  threadGroup: Schema.optionalKey(Schema.NullOr(Schema.String)),
  lifecycle: Schema.optionalKey(ThreadRow.fields.lifecycle),
  projectName: Schema.NullOr(Schema.String),
})

export type ThreadRevision = typeof SavedRevision.Type & {
  readonly quotaCheck?: QuotaCheck | undefined
  readonly cwd?: string
  readonly start?: NonNullable<ThreadDetail['startup']> & {
    readonly startedAt: ThreadDetail['lastActivityAt']
    readonly group: NonNullable<ThreadDetail['group']> | null
  }
  readonly branch: string | null
  readonly live: boolean | null
  readonly quota: Quota | undefined
  readonly memory?: number
}

export const emptyRevision: ThreadRevision = {
  sequence: 0,
  readSequence: 0,
  branch: null,
  model: null,
  thinking: null,
  speed: null,
  account: null,
  archivedAt: null,
  savedTitle: null,
  projectName: null,
  pinnedAt: null,
  live: false,
  quota: undefined,
}
