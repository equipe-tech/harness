import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { Mention } from '@harness/contracts/mention'
import type { ThreadSettingsError, UpdateThreadSettings } from '@harness/contracts/thread-settings'
import type {
  ContinueWithModel,
  FollowThread,
  SetQuotaResume,
  SubmitThreadInput,
  ThreadOutput,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import type { Effect, Stream } from 'effect'

import type { submitReply } from './thread-attempt.ts'

export type ThreadCommands = {
  readonly acceptedInput: (request: SubmitThreadInput) => Effect.Effect<boolean, WorkspaceError>
  readonly submit: (
    request: SubmitThreadInput,
    mentions?: ReadonlyArray<Mention>,
  ) => Effect.Effect<InputId, WorkspaceError>
  readonly submitReply: (
    request: SubmitThreadInput,
    reopen: Parameters<typeof submitReply>[3],
  ) => ReturnType<typeof submitReply>
  readonly cancel: (id: ThreadId, runId: RunId) => Effect.Effect<void, WorkspaceError>
  readonly stop: (id: ThreadId) => Effect.Effect<void, WorkspaceError>
  readonly setQuotaResume: (request: SetQuotaResume) => Effect.Effect<void, WorkspaceError>
  readonly continueWithModel: (request: ContinueWithModel) => Effect.Effect<void, WorkspaceError>
  readonly cancelInput: (id: ThreadId, inputId: InputId) => Effect.Effect<void, WorkspaceError>
  readonly follow: (request: FollowThread) => Stream.Stream<ThreadOutput, WorkspaceError>
  readonly updateSettings: (
    request: UpdateThreadSettings,
  ) => Effect.Effect<void, WorkspaceError | ThreadSettingsError>
}
