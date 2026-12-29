import type { ThreadId } from '@harness/contracts/ids'
import { Command } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { AppMessage } from './app-state.ts'
import {
  DeleteThread,
  GetThreadDeletion,
  openedDeletion,
} from './workspace/components/ThreadDeletion.ts'
import { answeredPrompt, shownPrompt, withoutPrompt } from './workspace/deletion-prompts.ts'
import { deletingThread, startedThreadChange } from './workspace/thread-changes.ts'
import { leftParent } from './workspace/worker-panel.ts'

const loadDeletion = (id: ThreadId) =>
  GetThreadDeletion.make({ id }).pipe(
    Command.match({
      onSuccess: (impact) => AppMessage.LoadedDeletion({ id, impact }),
      onFailure: ({ reason }) => AppMessage.FailedDelete({ id, reason }),
    }),
  )

export const threadDeletionUpdates = {
  RequestedDelete: AppDef.update('RequestedDelete', ($, { id }) =>
    shownPrompt($.model.deletions) !== null || deletingThread($.model.threadChanges, id)
      ? $.evolve({ threadOptions: false, threadMenu: null })
      : $.evolve({
          threadOptions: false,
          threadMenu: null,
          deletions: (prompts) => [...prompts, openedDeletion(id)],
        }).run(loadDeletion(id)),
  ),
  LoadedDeletion: AppDef.update('LoadedDeletion', ($, { id, impact }) =>
    $.evolve({
      deletions: (prompts) =>
        prompts.map((prompt) => (prompt.id === id ? { ...prompt, impact } : prompt)),
    }),
  ),
  ConfirmedDelete: AppDef.update('ConfirmedDelete', ($) => {
    const prompt = shownPrompt($.model.deletions)

    if (prompt === null || prompt.impact === null || prompt.kept !== null) {
      return $.model
    }

    const { id } = prompt

    return $.evolve({
      ...startedThreadChange($.model, id, { _tag: 'Delete' }),
      deletions: (prompts) =>
        prompts.map((entry) =>
          entry === prompt ? { ...prompt, sending: true, error: null } : entry,
        ),
      workerPanel: (panel) => leftParent(panel, id),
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
    const prompt = $.model.deletions.find((entry) => entry.id === id)

    if (prompt === undefined) {
      return $.model
    }

    const changed = reason === 'DeletionChanged'

    const failed = $.evolve({
      threadChanges: (changes) =>
        changes.filter((change) => change.id !== id || change.edit._tag !== 'Delete'),
      deletions: (prompts) =>
        answeredPrompt(prompts, {
          ...prompt,
          sending: false,
          error: reason,
          impact: changed ? null : prompt.impact,
        }),
    })

    return changed ? failed.run(loadDeletion(id)) : failed
  }),
  ClosedDeletion: AppDef.update('ClosedDeletion', ($) => {
    const prompt = shownPrompt($.model.deletions)

    return prompt === null
      ? $.model
      : $.evolve({ deletions: (prompts) => withoutPrompt(prompts, prompt.id) })
  }),
}
