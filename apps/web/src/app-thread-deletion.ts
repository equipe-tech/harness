import type { ThreadId } from '@harness/contracts/ids'
import { Command } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { selectedId } from './app-queries.ts'
import { AppMessage } from './app-state.ts'
import { deletionStarted } from './app-thread-delivery.ts'
import { restoredPanel } from './app-thread-navigation.ts'
import {
  DeleteThread,
  GetThreadDeletion,
  openedDeletion,
} from './workspace/components/ThreadDeletion.ts'
import {
  answeredPrompt,
  sentPrompt,
  shownPrompt,
  shownThreadPrompt,
  threadPrompt,
  withoutPrompt,
} from './workspace/deletion-prompts.ts'
import { startedThreadChange } from './workspace/thread-changes.ts'
import { closedPanel } from './workspace/worker-panel.ts'

const loadDeletion = (id: ThreadId) =>
  GetThreadDeletion.make({ id }).pipe(
    Command.match({
      onSuccess: (impact) => AppMessage.LoadedDeletion({ id, impact }),
      onFailure: ({ reason }) => AppMessage.FailedDelete({ id, reason }),
    }),
  )

type Update = Parameters<typeof restoredPanel>[0] & {
  readonly props: { readonly selected: ThreadId | null }
}

const showsThread = ({ queries, model, props }: Update, id: ThreadId) =>
  selectedId(queries.workspace, model, props.selected) === id

export const threadDeletionUpdates = {
  RequestedDelete: AppDef.update('RequestedDelete', ($, { id }) =>
    shownPrompt($.model.deletions) !== null || deletionStarted($.model, id)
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
        prompts.map((prompt) =>
          prompt._tag === 'Thread' && prompt.id === id ? { ...prompt, impact } : prompt,
        ),
    }),
  ),
  ConfirmedDelete: AppDef.update('ConfirmedDelete', ($) => {
    const prompt = shownThreadPrompt($.model.deletions)

    if (prompt === null || prompt.impact === null || prompt.kept !== null) {
      return $.model
    }

    const { id } = prompt

    return $.evolve({
      ...startedThreadChange($.model, id, { _tag: 'Delete' }),
      deletions: (prompts) => sentPrompt(prompts, id),
      ...(showsThread($, id) && { workerPanel: closedPanel($.model.workerPanel) }),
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
    const prompt = threadPrompt($.model.deletions, id)

    if (prompt === undefined) {
      return $.model
    }

    const changed = reason === 'DeletionChanged'

    const failed = $.combine(
      ($) =>
        $.evolve({
          threadChanges: (changes) =>
            changes.filter((change) => change.id !== id || change.edit._tag !== 'Delete'),
          deletions: (prompts) =>
            answeredPrompt(prompts, {
              ...prompt,
              sending: false,
              error: reason,
              impact: changed ? null : prompt.impact,
            }),
        }),
      ($) =>
        prompt.sending && showsThread($, id)
          ? $.evolve({ workerPanel: restoredPanel($, id) })
          : $.model,
    )

    return changed ? failed.run(loadDeletion(id)) : failed
  }),
  ClosedDeletion: AppDef.update('ClosedDeletion', ($) => {
    const prompt = shownThreadPrompt($.model.deletions)

    return prompt === null
      ? $.model
      : $.evolve({ deletions: (prompts) => withoutPrompt(prompts, prompt.id) })
  }),
}
