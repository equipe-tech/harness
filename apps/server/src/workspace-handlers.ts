import { WorkspaceError, WorkspaceLiveRpc, WorkspaceRpc } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'

import { ProjectFolders } from './project-folders.ts'
import { ThreadCreation } from './thread-creation.ts'
import { ThreadExecution } from './thread-execution.ts'
import { watchThread, WorkspaceReader } from './workspace.ts'

export const workspaceHandlers = (live: boolean) =>
  Layer.mergeAll(
    WorkspaceRpc.toLayer(
      Effect.gen(function* () {
        const reader = yield* WorkspaceReader
        const execution = yield* ThreadExecution
        const folders = yield* ProjectFolders
        const creation = yield* ThreadCreation

        return {
          GetWorkspace: reader.GetWorkspace,
          GetThread: reader.GetThread,
          MarkThreadRead: live
            ? reader.MarkThreadRead
            : () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
          UpdateThreadSettings: execution.updateSettings,
          UploadAttachment: execution.uploadAttachment,
          GetThreadAttachment: ({ id, attachmentId }) => execution.getAttachment(id, attachmentId),
          SubmitThreadInput: execution.submit,
          CancelThreadRun: ({ id, runId }) => execution.cancel(id, runId),
          CancelThreadInput: ({ id, inputId }) => execution.cancelInput(id, inputId),
          GetNewChat: () =>
            Effect.all({
              data: folders.newChat,
              quotas: reader.GetQuotas().pipe(Effect.orElseSucceed(() => ({}))),
            }).pipe(Effect.map(({ data, quotas }) => ({ ...data, quotas }))),
          BrowseFolders: ({ path }) => folders.browse(path),
          AddProject: ({ path }) => folders.add(path),
          GetProjectCheckout: ({ project }) => folders.checkout(project),
          CreateThread: creation.create,
        }
      }),
    ),
    WorkspaceLiveRpc.toLayer(
      Effect.gen(function* () {
        const reader = yield* WorkspaceReader
        const execution = yield* ThreadExecution

        return {
          WatchThread: ({ id }) => watchThread(reader, id),
          FollowThread: execution.follow,
        }
      }),
    ),
  )
