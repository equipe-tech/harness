import type { ThreadId } from '@harness/contracts/ids'
import type { ChangeSideChat, StartSideChat } from '@harness/contracts/side-chat'
import { sideChatsHeader } from '@harness/contracts/side-chat'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { Workspace } from '@harness/contracts/workspace-sync'
import { Effect } from 'effect'

import type { SideChats } from './side-chats.ts'

export const sideChatHandlers = (
  sideChats: SideChats['Service'],
  ensureReady: (id: ThreadId) => Effect.Effect<void, WorkspaceError>,
) => ({
  StartSideChat: (request: StartSideChat) =>
    Effect.andThen(ensureReady(request.parent), sideChats.start(request)),
  ChangeSideChat: (request: ChangeSideChat) => sideChats.change(request),
  DeleteSideChat: ({ id }: { readonly id: ThreadId }) => sideChats.remove(id),
})

export const showsSideChats = (headers: Readonly<Record<string, string | undefined>>) =>
  headers[sideChatsHeader] === '1'

export const withoutSideChats = (workspace: Workspace): Workspace => {
  const threads = workspace.threads.filter(({ sideChat }) => sideChat === undefined)

  return threads.length === workspace.threads.length ? workspace : { ...workspace, threads }
}
