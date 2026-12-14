import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'

type ReportWindow = { readonly startedAt: number; readonly recordedAt: number }

type FileTimes = { readonly birthtimeMs: bigint; readonly mtimeMs: bigint }

type ReportStat = FileTimes & {
  readonly size: bigint
  readonly nlink: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
}

export const checkDesktopReport = (
  { startedAt, recordedAt }: ReportWindow,
  { birthtimeMs, mtimeMs }: FileTimes,
) =>
  birthtimeMs > 0n && birthtimeMs >= startedAt && birthtimeMs <= recordedAt && mtimeMs <= recordedAt
    ? Effect.void
    : Effect.fail(new WorkspaceError({ reason: 'NotFound' }))

export const readDesktopReport = <A>(
  window: ReportWindow,
  before: ReportStat,
  read: Effect.Effect<A, WorkspaceError>,
  stat: Effect.Effect<ReportStat, WorkspaceError>,
) =>
  Effect.gen(function* () {
    const content = yield* read
    const after = yield* stat

    yield* checkDesktopReport(window, after)

    if (
      after.nlink !== 1n ||
      after.size !== before.size ||
      after.mtimeNs !== before.mtimeNs ||
      after.ctimeNs !== before.ctimeNs
    ) {
      return yield* new WorkspaceError({ reason: 'NotFound' })
    }

    return content
  })
