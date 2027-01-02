import { buttonClass } from '#components/Button'

import { groupDraftRecovery } from './app-group-draft-recovery.ts'
import type { H, WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { failedStarts, fanoutKey, holdsFanout, isStarting } from './workspace/model-fanouts.ts'
import type { ModelFanoutRun } from './workspace/model-fanouts.ts'
import { groupDraftKey } from './workspace/new-chat-draft.ts'
import { failureCopy } from './workspace/new-chat-state.ts'

export const draftOf = ({ newChatDraft, groupDrafts }: AppModel, key: string | undefined) =>
  key === undefined ? newChatDraft : (groupDrafts[key]?.draft ?? null)

export const shownKey = ({ chatProject, chatGroup }: AppModel) =>
  chatProject !== null && chatGroup !== null ? groupDraftKey(chatProject, chatGroup) : undefined

const recoveryActions = (h: H, { id, draft }: ModelFanoutRun, blocked: boolean) => [
  h.p.class('truncate').children(draft.message.text.trim().slice(0, 100) || 'Image attachment'),
  h.div.class('draft-recovery-actions').children(
    h.button
      .class(buttonClass({ variant: 'secondary' }))
      .attr('type', 'button')
      .disabled(blocked)
      .on('click', AppMessage.RestoredFanout({ id }))
      .children('Restore prompt'),
    h.button
      .class(buttonClass({ variant: 'ghost' }))
      .attr('type', 'button')
      .on('click', AppMessage.DiscardedFanout({ id }))
      .children('Discard draft'),
  ),
]

const isShown = (model: AppModel, run: ModelFanoutRun) => {
  if (isStarting(run)) {
    return false
  }

  const key = fanoutKey(run)

  return !run.restored || (key === shownKey(model) && holdsFanout(run, draftOf(model, key)))
}

const recoveryRows = (h: H, model: AppModel) =>
  model.fanouts
    .filter((run) => isShown(model, run))
    .map((run) =>
      h.section
        .key(run.id)
        .class('draft-recovery')
        .children(
          ...failedStarts(run).map(({ name, reason }) =>
            h.p.attr('role', 'alert').children(`${name}: ${failureCopy[reason]}`),
          ),
          ...(run.restored ? [] : recoveryActions(h, run, draftOf(model, fanoutKey(run)) !== null)),
        ),
    )

export const draftRecovery = (h: H, model: AppModel, workspace: WorkspaceResult) => {
  const rows = recoveryRows(h, model)
  const groups = groupDraftRecovery(h, model, workspace)

  return rows.length === 0 ? groups : h.div.children(...rows, groups)
}
