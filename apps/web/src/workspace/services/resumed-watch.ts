import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schedule, Stream } from 'effect'

export const watchRetry = Schedule.min([
  Schedule.exponential('400 millis'),
  Schedule.spaced('5 seconds'),
]).pipe(
  Schedule.while(({ input }: { readonly input: WorkspaceError }) => input.reason === 'Unavailable'),
)

export const unknownRequest = (defect: unknown) =>
  typeof defect === 'string' && defect.startsWith('Unknown request tag: ')

const unavailable = () => new WorkspaceError({ reason: 'Unavailable' })

export const supportedWatch = <A>(watch: Stream.Stream<A, WorkspaceError>) =>
  Stream.catchDefect(watch, (defect) =>
    Stream.fail(
      unknownRequest(defect) ? new WorkspaceError({ reason: 'ServerOutdated' }) : unavailable(),
    ),
  )

type Watched = { readonly _tag: string; readonly reconnecting?: true }

export const resumedWatch = <Frame, Page extends Watched>(
  watch: Stream.Stream<Frame, WorkspaceError>,
  accepted: (held: Page | undefined, frame: Frame) => Page | undefined,
): Stream.Stream<Page, WorkspaceError> =>
  Stream.suspend(() => {
    let held: Page | undefined

    return supportedWatch(watch).pipe(
      Stream.mapEffect((frame) => {
        const next = accepted(held, frame)

        if (next === undefined) {
          return Effect.fail(unavailable())
        }

        held = next

        return Effect.succeed(next)
      }),
      Stream.concat(Stream.fail(unavailable())),
      Stream.catch((error) => {
        if (error.reason !== 'Unavailable' || !held || held.reconnecting) {
          return Stream.fail(error)
        }

        held = { ...held, reconnecting: true }

        return Stream.succeed(held).pipe(Stream.concat(Stream.fail(error)))
      }),
      Stream.retry(watchRetry),
    )
  })
