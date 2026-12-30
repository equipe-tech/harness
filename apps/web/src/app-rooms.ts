import { AppDef } from './app-definition.ts'

export const roomPanelUpdates = {
  OpenedRoom: AppDef.update('OpenedRoom', ($) => $.model),
  RequestedRoomOn: AppDef.update('RequestedRoomOn', ($) => $.model),
  RequestedRoomOff: AppDef.update('RequestedRoomOff', ($) => $.model),
  ClosedRoomOff: AppDef.update('ClosedRoomOff', ($) => $.model),
  ConfirmedRoomOff: AppDef.update('ConfirmedRoomOff', ($) => $.model),
  SettledRoomChange: AppDef.update('SettledRoomChange', ($) => $.model),
  ChangedRoomMenu: AppDef.update('ChangedRoomMenu', ($) => $.model),
}
