import { Schema } from 'effect'

import { ThreadId } from './ids.ts'

export const CheckoutFailure = Schema.Literals([
  'WorkingDirectoryMissing',
  'RepositoryUnavailable',
  'WorktreeMissing',
  'WorktreeConflict',
  'BranchMissing',
  'RemoteUnavailable',
  'RemoteBranchMissing',
  'PermissionDenied',
  'InsufficientDiskSpace',
  'ModelUnavailable',
])

export type CheckoutFailure = typeof CheckoutFailure.Type

export const CheckoutReport = Schema.Struct({
  id: ThreadId,
  path: Schema.NonEmptyString,
  project: Schema.NullOr(Schema.NonEmptyString),
  branch: Schema.NullOr(Schema.NonEmptyString),
  head: Schema.NullOr(Schema.NonEmptyString),
  fetchFrom: Schema.optionalKey(Schema.NonEmptyString),
  remote: Schema.NullOr(Schema.NonEmptyString),
  alternate: Schema.NullOr(Schema.NonEmptyString),
  reconnectBlocked: Schema.optionalKey(Schema.Literal('Captain')),
  failure: Schema.NullOr(CheckoutFailure),
  revision: Schema.NonEmptyString,
})

export type CheckoutReport = typeof CheckoutReport.Type

export const RepairCheckout = Schema.Struct({
  id: ThreadId,
  revision: Schema.NonEmptyString,
  action: Schema.TaggedUnion({
    Restore: {},
    Commit: {},
    Remote: {},
    Fetch: {},
    Reconnect: { path: Schema.NonEmptyString },
  }),
})

export type RepairCheckout = typeof RepairCheckout.Type

export const RetentionHours = Schema.Literals([0, 1, 24, 72, 168, 'Keep'])

export const StorageEvent = Schema.Struct({
  at: Schema.Natural,
  path: Schema.NonEmptyString,
  action: Schema.Literals(['Removed', 'Restored', 'Reconnected', 'Fetched', 'Snapshot', 'Failed']),
  detail: Schema.String,
})

export type StorageEvent = typeof StorageEvent.Type

export const StorageEntry = Schema.Struct({
  path: Schema.NonEmptyString,
  project: Schema.NonEmptyString,
  branch: Schema.NullOr(Schema.NonEmptyString),
  bytes: Schema.NullOr(Schema.Natural),
  state: Schema.Literals(['Active', 'Archived', 'Reclaimed', 'Missing', 'Orphan']),
  eligible: Schema.Boolean,
  snapshot: Schema.NullOr(Schema.NonEmptyString),
  revision: Schema.NonEmptyString,
})

export type StorageEntry = typeof StorageEntry.Type

export const StorageReport = Schema.Struct({
  hours: RetentionHours,
  snapshotChanges: Schema.Boolean,
  freeBytes: Schema.NullOr(Schema.Natural),
  entries: Schema.Array(StorageEntry),
  events: Schema.Array(StorageEvent),
})

export type StorageReport = typeof StorageReport.Type

export const StoragePolicy = Schema.Struct({
  hours: RetentionHours,
  snapshotChanges: Schema.Boolean,
})

export type StoragePolicy = typeof StoragePolicy.Type

export const CleanStorage = Schema.Struct({
  path: Schema.NonEmptyString,
  revision: Schema.NonEmptyString,
})

export type CleanStorage = typeof CleanStorage.Type
