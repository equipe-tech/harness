import { ThreadId } from '@harness/contracts/ids'

import { hostsParticipants, participantScope } from './app-participant-watch.ts'
import type { ParticipantScope } from './app-participant-watch.ts'
import { listedThread } from './app-queries.ts'
import type { RoomPart } from './app-room-view.ts'
import type { H, WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { participantPanel } from './workspace/components/ParticipantPanel.ts'
import { shownParticipants } from './workspace/worker-panel.ts'

const activity = ({ participants }: ParticipantScope): 'Waiting' | 'Running' | undefined => {
  const statuses = new Set(participants.map(({ summary }) => summary?.status))

  return statuses.has('Waiting') ? 'Waiting' : statuses.has('Running') ? 'Running' : undefined
}

export const participantEntry = (workspace: WorkspaceResult, model: AppModel) => {
  const { selected: conversation, workerPanel } = model

  if (conversation === null) {
    return undefined
  }

  const scope = participantScope(model, workspace, conversation)

  if (!scope) {
    return undefined
  }

  const shown = shownParticipants(workerPanel) === conversation
  const origin = listedThread(workspace, scope.view.origin ?? null)

  return {
    count: scope.participants.length,
    status: activity(scope),
    shown,
    toggle: () =>
      shown
        ? AppMessage.ClosedWorkerPanel()
        : AppMessage.OpenedParticipants({ conversation, id: ThreadId.make(crypto.randomUUID()) }),
    origin: origin && {
      title: origin.title,
      open: AppMessage.PickedThread({ id: origin.id }),
    },
  }
}

export type ParticipantEntry = ReturnType<typeof participantEntry>

const unavailable = (h: H, failed: boolean): RoomPart =>
  h.div
    .class('participants')
    .children(
      failed
        ? h.p
            .class('room-message')
            .attr('role', 'alert')
            .children('Participants are not available in this conversation.')
        : h.div
            .class('room-loading')
            .attrs({ role: 'progressbar', 'aria-label': 'Loading participants' }),
    )

export const participantsView = (
  h: H,
  workspace: WorkspaceResult,
  conversation: ThreadId,
  model: AppModel,
) => {
  const scope = participantScope(model, workspace, conversation)
  const count = scope?.participants.length ?? 0
  const offered = hostsParticipants(workspace, model, conversation)

  if (!offered || (count === 0 && shownParticipants(model.workerPanel) !== conversation)) {
    return undefined
  }

  return {
    count,
    opened: AppMessage.OpenedParticipants({
      conversation,
      id: ThreadId.make(crypto.randomUUID()),
    }),
    body: () =>
      scope
        ? participantPanel(h, scope, model)
        : unavailable(h, model.participants.watched?.conversation === conversation),
  }
}
