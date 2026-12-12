import { ThreadId } from '@harness/contracts/ids'
import { Schema } from 'effect'
import { Command } from 'effect/ui'

export class RememberThread extends Command.Service<RememberThread>()('workspace/RememberThread', {
  args: {
    id: ThreadId,
    replace: Schema.optionalKey(Schema.Boolean),
    commitFrom: Schema.optionalKey(ThreadId),
  },
  success: Schema.Void,
}) {}
