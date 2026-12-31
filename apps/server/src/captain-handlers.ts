import type {
  AppointCaptain,
  CaptainWork,
  CaptainWorkTarget,
  StandingOrders,
} from '@harness/contracts/captain'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { CreateThread } from '@harness/contracts/workspace-rpc'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect } from 'effect'

import type { ThreadExecution } from './thread-execution.ts'
import { readOnly, unavailable } from './workspace-unavailable.ts'

type RequestCancellation = (
  source: ThreadId,
  request: InputId,
  discard: Effect.Effect<CaptainWork | undefined, WorkspaceError>,
) => Effect.Effect<unknown, WorkspaceError>

export type CaptainActions = {
  readonly appoint: (request: AppointCaptain) => Effect.Effect<ThreadId, WorkspaceError>
  readonly work: (id: ThreadId) => Effect.Effect<ReadonlyArray<CaptainWork>, WorkspaceError>
  readonly end: (
    id: ThreadId,
    target: CaptainWorkTarget,
  ) => Effect.Effect<ReadonlyArray<CaptainWork>, WorkspaceError>
  readonly orders: (project: string) => Effect.Effect<StandingOrders, WorkspaceError>
  readonly save: (
    project: string,
    orders: StandingOrders,
  ) => Effect.Effect<StandingOrders, WorkspaceError>
}

export const readOnlyCaptain: CaptainActions = {
  appoint: readOnly,
  work: readOnly,
  end: readOnly,
  orders: readOnly,
  save: readOnly,
}

const captainError = (error: unknown) => (error instanceof WorkspaceError ? error : unavailable())

export const captainActions = (
  catalog: ThreadCatalog['Service'],
  execution: ThreadExecution['Service'],
  place: (
    request: CreateThread,
    replaces: ThreadId | undefined,
  ) => Effect.Effect<{ readonly id: ThreadId }, WorkspaceError>,
  cancelRequest: RequestCancellation = (_source, _request, discard) => discard,
): CaptainActions => {
  const work = (id: ThreadId) => catalog.captainWork.get(id).pipe(Effect.mapError(captainError))

  const appoint = Effect.fnUntraced(function* ({ replaces, ...request }: AppointCaptain) {
    const { project, inputId } = request

    const saved = yield* catalog.captain
      .origin(project, inputId)
      .pipe(Effect.mapError(captainError))

    const id = saved ?? (yield* place({ ...request, checkout: { _tag: 'Current' } }, replaces)).id

    const pending = yield* work(id).pipe(Effect.orElseSucceed(() => []))

    if (pending.some((item) => item._tag === 'Input' && item.inputId === inputId)) {
      yield* execution.continueRun(id)
    }

    execution.changes.publish(id, 'Interactive')

    if (replaces && replaces !== id) {
      execution.changes.publish(replaces, 'Interactive')
    }

    return id
  })

  const cancel = Effect.fnUntraced(function* (id: ThreadId, item: CaptainWork | undefined) {
    switch (item?._tag) {
      case 'Run':
        return yield* execution.cancel(id, item.runId)
      case 'Input':
        return yield* execution.withdrawCaptainInput(id, item.inputId)
      case undefined:
      case 'Request':
        return
      case 'Watch':
        return yield* (
          execution.watches?.cancel(id, item.id, undefined, item.state === 'Ended', (operation) =>
            execution.withInputGate(id, operation).pipe(
              Effect.catchIf(
                (error) => error instanceof WorkspaceError && error.reason === 'Busy',
                () => Effect.succeed(undefined),
              ),
            ),
          ) ?? readOnly()
        ).pipe(Effect.mapError(captainError))
    }
  })

  const end = Effect.fnUntraced(function* (id: ThreadId, target: CaptainWorkTarget) {
    const begin = catalog.captainWork.end(id, target).pipe(Effect.mapError(captainError))

    if (target._tag === 'Request') {
      yield* cancelRequest(id, target.request, execution.withInputGate(id, begin)).pipe(
        Effect.catchIf(
          ({ reason }) => reason === 'Busy',
          () => Effect.void,
        ),
      )
    } else {
      yield* cancel(id, yield* begin)
    }

    execution.changes.publish(id, 'Durable')

    return yield* work(id)
  })

  return {
    appoint,
    work,
    end,
    orders: (project) => catalog.standingOrders.get(project).pipe(Effect.mapError(captainError)),
    save: (project, orders) =>
      catalog.standingOrders.save(project, orders).pipe(Effect.mapError(captainError)),
  }
}

export const captainHandlers = ({ appoint, work, end, orders, save }: CaptainActions) => ({
  AppointCaptain: appoint,
  GetCaptainWork: ({ id }: { readonly id: ThreadId }) => work(id),
  EndCaptainWork: ({
    id,
    work: item,
  }: {
    readonly id: ThreadId
    readonly work: CaptainWorkTarget
  }) => end(id, item),
  GetStandingOrders: ({ project }: { readonly project: string }) => orders(project),
  SaveStandingOrders: ({ project, ...next }: StandingOrders & { readonly project: string }) =>
    save(project, next),
})
