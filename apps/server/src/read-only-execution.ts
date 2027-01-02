import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Stream } from 'effect'

import { readOnlyDelivery } from './agent-delivery.ts'
import { makeRemoteCommands } from './remote-commands.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { readOnly } from './workspace-unavailable.ts'

export const readOnlyExecution = {
  changes: makeThreadChanges(),
  runSnapshots: {
    changes: () => Effect.succeed([]),
    files: readOnly,
    release: () => Effect.void,
  },
  remoteCommands: makeRemoteCommands(),
  checkout: { use: readOnly, reserveSwitch: readOnly },
  ...readOnlyDelivery,
  tail: () => undefined,
  uploadAttachment: readOnly,
  validateSubmission: readOnly,
  acceptedInput: readOnly,
  submit: readOnly,
  signalRead: () => Effect.void,
  submitReply: readOnly,
  cancel: readOnly,
  stop: readOnly,
  setQuotaResume: readOnly,
  continueWithModel: readOnly,
  cancelInput: readOnly,
  follow: () => Stream.fail(new WorkspaceError({ reason: 'ReadOnly' })),
  updateSettings: readOnly,
  closeCommandSessions: () => Effect.void,
  releaseTaskWorktrees: () => Effect.void,
  summarizeInheritance: readOnly,
  releasePausedRun: () => Effect.void,
  continueRun: () => Effect.void,
  inTurn: <A, E>(_id: ThreadId, work: Effect.Effect<A, E>) => work,
  withIdleCheckout: () => Effect.succeedNone,
  activeRuns: Effect.succeed(0),
  working: Stream.make(false),
}
