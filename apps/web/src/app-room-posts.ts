import { AppDef } from './app-definition.ts'

export const roomPostUpdates = {
  EditedRoomDraft: AppDef.update('EditedRoomDraft', ($) => $.model),
  MovedRoomCaret: AppDef.update('MovedRoomCaret', ($) => $.model),
  HighlightedRoomRow: AppDef.update('HighlightedRoomRow', ($) => $.model),
  ClosedRoomDrawer: AppDef.update('ClosedRoomDrawer', ($) => $.model),
  PickedRoomMention: AppDef.update('PickedRoomMention', ($) => $.model),
  EnteredRoomDraft: AppDef.update('EnteredRoomDraft', ($) => $.model),
  SubmittedRoomPost: AppDef.update('SubmittedRoomPost', ($) => $.model),
  SavedRoomPost: AppDef.update('SavedRoomPost', ($) => $.model),
  AcceptedRoomPost: AppDef.update('AcceptedRoomPost', ($) => $.model),
  RejectedRoomPost: AppDef.update('RejectedRoomPost', ($) => $.model),
  CheckedRoomPost: AppDef.update('CheckedRoomPost', ($) => $.model),
  EchoedRoomPost: AppDef.update('EchoedRoomPost', ($) => $.model),
  CaughtUpRoom: AppDef.update('CaughtUpRoom', ($) => $.model),
  MissedRoomPost: AppDef.update('MissedRoomPost', ($) => $.model),
  RetriedRoomPost: AppDef.update('RetriedRoomPost', ($) => $.model),
  ReopenedRoomPost: AppDef.update('ReopenedRoomPost', ($) => $.model),
  DiscardedRoomPost: AppDef.update('DiscardedRoomPost', ($) => $.model),
  ResentRoomPost: AppDef.update('ResentRoomPost', ($) => $.model),
  SettledRoomResend: AppDef.update('SettledRoomResend', ($) => $.model),
  SettledRoomDraftSave: AppDef.update('SettledRoomDraftSave', ($) => $.model),
}
