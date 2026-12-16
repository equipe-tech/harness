import { Schema } from 'effect'

export const DesktopUpdateState = Schema.Struct({
  currentVersion: Schema.String,
  status: Schema.Literals(['Idle', 'Checking', 'Current', 'Downloading', 'Ready', 'Failed']),
  version: Schema.NullOr(Schema.String),
  percent: Schema.NullOr(Schema.Number),
  releaseNotes: Schema.NullOr(Schema.String),
  releaseUrl: Schema.NullOr(Schema.String),
  failure: Schema.NullOr(Schema.Literals(['Check', 'Download', 'Install'])),
  notApplied: Schema.NullOr(Schema.String),
})

export type DesktopUpdateState = typeof DesktopUpdateState.Type

export const DesktopUpdateInstall = Schema.Struct({
  version: Schema.String,
  activeRuns: Schema.NullOr(Schema.Int),
})

export const DesktopUpdateInstallResult = Schema.Literals([
  'Installing',
  'Cancelled',
  'Unavailable',
  'Failed',
])
