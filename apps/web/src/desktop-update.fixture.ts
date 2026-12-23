import type { DesktopUpdateState } from '@harness/contracts/desktop-update'

export const idle: DesktopUpdateState = {
  currentVersion: '1.3.0',
  status: 'Idle',
  version: null,
  percent: null,
  releaseNotes: null,
  releaseUrl: null,
  failure: null,
  notApplied: null,
}
