import { Record } from 'effect'

import { buttonClass } from '#components/Button'
import { describedHint } from '#components/ControlHint'
import { ReturnFocus } from '#components/ReturnFocus'

import { listedProjectName } from './app-group-draft-recovery.ts'
import type { H, WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { editorIsFree } from './workspace/new-chat-draft.ts'
import type { NewChatDraft } from './workspace/new-chat-draft.ts'
import { confirmedThreads } from './workspace/new-chat-state.ts'

const failedCaptain = (
  h: H,
  inputId: string,
  { message, images }: NewChatDraft,
  project: string,
  free: boolean,
) => {
  const text = message.text.trim() || images.map(({ file }) => file.name).join(', ')
  const preview = text.length > 100 ? `${text.slice(0, 100).trimEnd()}…` : text

  return h.div.key(inputId).children(
    h.p
      .attrs({ role: 'alert', title: text })
      .children(`Could not start the captain of ${project}: ${preview}`),
    h.div.class('draft-recovery-actions').children(
      h.button
        .class(buttonClass({ variant: 'ghost' }))
        .attr('type', 'button')
        .onMount(ReturnFocus({ container: '.new-chat-sheet', target: '[role="textbox"]' }))
        .on('click', AppMessage.DismissedCaptain({ inputId }))
        .children('Dismiss'),
      h.div
        .attrs(describedHint(free ? undefined : 'Send or clear the current draft first'))
        .children(
          h.button
            .class(buttonClass({ variant: 'secondary' }))
            .attr('type', 'button')
            .disabled(!free)
            .on('click', AppMessage.ReopenedCaptain({ inputId }))
            .children('Open draft'),
        ),
    ),
  )
}

export const failedCaptains = (
  h: H,
  { appointments, newChatDraft }: AppModel,
  workspace: WorkspaceResult,
) => {
  const threads = confirmedThreads(workspace) ?? []
  const failed = Record.toEntries(appointments).filter(([, { draft }]) => draft.failure)

  return (
    failed.length > 0 &&
    h.section
      .class('draft-recovery')
      .attr('aria-label', 'Captains that did not start')
      .children(
        failed.map(([inputId, { draft }]) =>
          failedCaptain(
            h,
            inputId,
            draft,
            listedProjectName(threads, draft.project ?? ''),
            editorIsFree(newChatDraft),
          ),
        ),
      )
  )
}
