import type { ThreadId } from '@harness/contracts/ids'
import { watchParticipants } from '@harness/contracts/participants'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Context, Layer, Schema, Stream } from 'effect'
import type { Schedule } from 'effect'

import { unavailable } from './workspace-recovery.ts'
import type { OpenWatch } from './WorkspaceClient.ts'

export const WatchedParticipants = Schema.Struct({
  ...watchParticipants.successSchema.success.fields,
  reconnecting: Schema.optionalKey(Schema.Literal(true)),
})

export type WatchedParticipants = typeof WatchedParticipants.Type

export class ParticipantWatch extends Context.Service<
  ParticipantWatch,
  (conversation: ThreadId) => Stream.Stream<WatchedParticipants, WorkspaceError>
>()('web/ParticipantWatch') {}

export const participantWatch = (
  open: OpenWatch,
  watchRetry: Schedule.Schedule<unknown, WorkspaceError>,
  unknownRequest: (defect: unknown) => boolean,
) =>
  Layer.succeed(ParticipantWatch, (conversation) =>
    Stream.suspend(() => {
      let held: WatchedParticipants | undefined

      return open((client, headers) =>
        client.WatchParticipants({ conversation }, { headers, streamBufferSize: 0 }),
      ).pipe(
        Stream.catchDefect((defect) =>
          Stream.fail(
            unknownRequest(defect)
              ? new WorkspaceError({ reason: 'ServerOutdated' })
              : unavailable(),
          ),
        ),
        Stream.map((view): WatchedParticipants => {
          held = view

          return view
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
    }),
  )
