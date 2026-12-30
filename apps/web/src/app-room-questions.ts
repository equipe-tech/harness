import { AppDef } from './app-definition.ts'

export const roomQuestionUpdates = {
  OpenedRoomQuestion: AppDef.update('OpenedRoomQuestion', ($) => $.model),
  ToggledRoomQuestion: AppDef.update('ToggledRoomQuestion', ($) => $.model),
  ToggledRoomMembers: AppDef.update('ToggledRoomMembers', ($) => $.model),
  ToggledRoomFinished: AppDef.update('ToggledRoomFinished', ($) => $.model),
  SubmittedRoomAnswer: AppDef.update('SubmittedRoomAnswer', ($) => $.model),
  SettledRoomAnswer: AppDef.update('SettledRoomAnswer', ($) => $.model),
  LostRoomAnswer: AppDef.update('LostRoomAnswer', ($) => $.model),
  LostRoomQuestion: AppDef.update('LostRoomQuestion', ($) => $.model),
}
