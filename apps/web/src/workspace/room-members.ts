import type { RoomSummary } from '@harness/contracts/room'
import type { ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { Function } from 'effect'

import type { AppModel } from '../app-state.ts'
import type { ArchiveChange } from './components/ThreadArchive.ts'
import { hasParent, isArchived } from './thread-summary.ts'

export const isRoomMember = (
  thread: ThreadSummary,
  { project, group }: RoomSummary,
  change?: ArchiveChange,
) =>
  thread.project === project &&
  thread.group?.id === group &&
  !isArchived(thread, change) &&
  !hasParent(thread)

const membersByThread = Function.memoize((threads: Workspace['threads']) =>
  Function.memoize((archives: AppModel['archives']) =>
    Function.memoize((room: RoomSummary) =>
      threads.filter((thread) => isRoomMember(thread, room, archives[thread.id])),
    ),
  ),
)

export const roomMembers = (
  threads: Workspace['threads'],
  room: RoomSummary,
  archives: AppModel['archives'],
): ReadonlyArray<ThreadSummary> => membersByThread(threads)(archives)(room)
