import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import { ProjectCheckout } from './checkout.ts'
import { ThreadId } from './ids.ts'
import { runChangeRpcs } from './run-changes.ts'
import { WorkspaceError } from './workspace-error.ts'
import {
  CheckoutReport,
  CleanStorage,
  RepairCheckout,
  StoragePolicy,
  StorageReport,
} from './workspace-repair.ts'

export const checkoutRpcs = [
  ...runChangeRpcs,
  Rpc.make('GetProjectCheckout', {
    payload: { project: Schema.NonEmptyString },
    success: ProjectCheckout,
    error: WorkspaceError,
  }),
  Rpc.make('GetCheckout', {
    payload: { id: ThreadId },
    success: CheckoutReport,
    error: WorkspaceError,
  }),
  Rpc.make('RepairCheckout', {
    payload: RepairCheckout,
    error: WorkspaceError,
  }).annotate(Rpc.ParseOptions, { onExcessProperty: 'error' }),
  Rpc.make('GetStorage', { success: StorageReport, error: WorkspaceError }),
  Rpc.make('SetStoragePolicy', {
    payload: StoragePolicy,
    error: WorkspaceError,
  }).annotate(Rpc.ParseOptions, { onExcessProperty: 'error' }),
  Rpc.make('CleanStorage', {
    payload: CleanStorage,
    error: WorkspaceError,
  }).annotate(Rpc.ParseOptions, { onExcessProperty: 'error' }),
] as const
