import type { Component } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import type { AppEvents } from './app-definition.ts'
import type { visibleWorkspace } from './app-sidebar-groups.ts'
import type { AppMessage, AppModel } from './app-state.ts'
import type { CountLostPosts } from './workspace/room-commands.ts'
import type { RoomLoss } from './workspace/room-panel.ts'

type Update = Parameters<typeof visibleWorkspace>[0]

type Count = Component.Step<AppModel, typeof AppMessage.Type, typeof AppEvents.Type, CountLostPosts>

export const startedRoomLoss = (_$: Update, _edit: RoomLoss['edit']): Count | undefined => undefined

export const roomLossUpdates = {
  CountedLostPosts: AppDef.update('CountedLostPosts', ($) => $.model),
  FailedLostPosts: AppDef.update('FailedLostPosts', ($) => $.model),
  ConfirmedRoomLoss: AppDef.update('ConfirmedRoomLoss', ($) => $.model),
  ClosedRoomLoss: AppDef.update('ClosedRoomLoss', ($) => $.model),
  RefusedRoomLoss: AppDef.update('RefusedRoomLoss', ($) => $.model),
}
