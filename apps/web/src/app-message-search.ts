import { AppDef } from './app-definition.ts'
import { AppMessage } from './app-state.ts'
import { pickedThread } from './app-thread-navigation.ts'

export const messageSearchUpdates = {
  PickedMessage: AppDef.update('PickedMessage', ($, { thread, sequence, query }) =>
    $.combine(
      ($) => pickedThread($, AppMessage.PickedThread({ id: thread })),
      ($) =>
        $.evolve({
          openedMessage: $.model.selected === thread ? { thread, sequence, query } : null,
        }),
    ),
  ),
  ShowedMessage: AppDef.update('ShowedMessage', ($) => $.evolve({ openedMessage: null })),
}
