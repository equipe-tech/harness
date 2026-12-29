import { Effect, Stream } from 'effect'

import { GetThread } from '../queries/GetThread.ts'

export const hoveredThread = (args: typeof GetThread.args.Type) =>
  Stream.unwrap(Effect.as(Effect.sleep('120 millis'), GetThread.changes(args))).pipe(
    Stream.interruptWhen(Effect.sleep('15 seconds')),
  )
