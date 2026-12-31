import { ThreadId } from '@harness/contracts/ids'
import { Schema } from 'effect'

export const captainMessages = {
  OpenedCaptainChat: { project: Schema.NonEmptyString },
  OpenedCaptainThread: { id: ThreadId },
  ClosedCaptainArchive: {},
}
