import type { ThreadSummary } from '@harness/contracts/workspace-rpc'

import type { AppMessage } from '../app-state.ts'
import type { Drawer } from './components/ComposerDrawer.ts'
import type { RoomDraft } from './room-panel.ts'

export const roomDrawer = (
  _key: string,
  _draft: RoomDraft,
  _members: ReadonlyArray<ThreadSummary>,
): Drawer<typeof AppMessage.Type> | undefined => undefined
