import type { ThreadId } from '@harness/contracts/ids'
import { Command } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { AppMessage } from './app-state.ts'
import {
  DeleteThread,
  GetThreadDeletion,
  openedDeletion,
} from './workspace/components/ThreadDeletion.ts'
import { deletingThread, startedThreadChange } from './workspace/thread-changes.ts'

const loadDeletion = (id: ThreadId) =>
  GetThreadDeletion.make({ id }).pipe(
    Command.match({
      onSuccess: (impact) => AppMessage.LoadedDeletion({ id, impact }),
      onFailure: ({ reason }) => AppMessage.FailedDelete({ id, reason }),
    }),
  )

export const threadDeletionUpdates = {
  RequestedDelete: AppDef.update('RequestedDelete', ($, { id }) =>
    $.model.deletion !== null || deletingThread($.model.threadChanges, id)
      ? $.evolve({ threadOptions: false, threadMenu: null })
      : $.evolve({ threadOptions: false, threadMenu: null, deletion: openedDeletion(id) }).run(
          loadDeletion(id),
        ),
  ),
  LoadedDeletion: AppDef.update('LoadedDeletion', ($, { id, impact }) =>
    $.model.deletion?.id === id
      ? $.evolve({ deletion: (prompt) => prompt && { ...prompt, impact } })
      : $.model,
  ),
  ConfirmedDelete: AppDef.update('ConfirmedDelete', ($) => {
    const prompt = $.model.deletion

    if (prompt === null || prompt.impact === null || prompt.sending || prompt.kept !== null) {
      return $.model
    }

    const { id } = prompt

    return $.evolve({
      ...startedThreadChange($.model, id, { _tag: 'Delete' }),
      deletion: { ...prompt, sending: true, error: null },
    }).run(
      DeleteThread.make({ id, confirmed: prompt.impact }).pipe(
        Command.match({
          onSuccess: (worktree) => AppMessage.DeletedThread({ id, worktree }),
          onFailure: ({ reason }) => AppMessage.FailedDelete({ id, reason }),
        }),
      ),
    )
  }),
  FailedDelete: AppDef.update('FailedDelete', ($, { id, reason }) => {
    const prompt = $.model.deletion

    if (prompt?.id !== id) {
      return $.model
    }

    const changed = reason === 'DeletionChanged'

    const failed = $.evolve({
      threadChanges: (changes) =>
        changes.filter((change) => change.id !== id || change.edit._tag !== 'Delete'),
      deletion: {
        ...prompt,
        sending: false,
        error: reason,
        impact: changed ? null : prompt.impact,
      },
    })

    return changed ? failed.run(loadDeletion(id)) : failed
  }),
  ClosedDeletion: AppDef.update('ClosedDeletion', ($) =>
    $.model.deletion?.sending === true ? $.model : $.evolve({ deletion: null }),
  ),
}
