import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'

type ReportWindow = { readonly startedAt: number; readonly recordedAt: number }

type FileTimes = { readonly birthtimeMs: bigint; readonly mtimeMs: bigint }

export const checkDesktopReport = (
  { startedAt, recordedAt }: ReportWindow,
  { birthtimeMs, mtimeMs }: FileTimes,
) =>
  birthtimeMs > 0n && birthtimeMs >= startedAt && birthtimeMs <= recordedAt && mtimeMs <= recordedAt
    ? Effect.void
    : Effect.fail(new WorkspaceError({ reason: 'NotFound' }))
