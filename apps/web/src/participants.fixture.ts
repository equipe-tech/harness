import { InputId, ThreadId } from '@harness/contracts/ids'
import type { ParticipantMessage } from '@harness/contracts/participants'
import type { ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { HtmlScene } from 'effect/ui/html/testing'
import { Story } from 'effect/ui/testing'

import { threadDetail, threadSummary } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { blankParticipantDraft, initialParticipants } from './workspace/participants.ts'
import type { ParticipantDraft } from './workspace/participants.ts'
import type { SavedParticipantDraft } from './workspace/saved-participant-drafts.ts'
import type { WatchedParticipants } from './workspace/services/ParticipantWatch.ts'
import { openedParticipants } from './workspace/worker-panel.ts'

export const hostId = ThreadId.make('host')
export const reviewerId = ThreadId.make('5c0e4c4e-6c5a-4a3c-8f55-7a4f8f1c0a01')
export const testerId = ThreadId.make('5c0e4c4e-6c5a-4a3c-8f55-7a4f8f1c0a02')
export const firstInput = InputId.make('input-1')

export const host = threadSummary({ id: hostId, title: 'Ship exports' })
export const reviewer = threadSummary({ id: reviewerId, title: 'Reviewer' })
export const tester = threadSummary({ id: testerId, title: 'Tester' })

export const conversationWorkspace = (...threads: ReadonlyArray<ThreadSummary>): Workspace => ({
  threads: [host, ...threads],
  preview: false,
})

export const participantView = (
  changes: Partial<WatchedParticipants> = {},
): WatchedParticipants => ({
  conversation: hostId,
  participants: [reviewerId],
  messages: [],
  collaboration: true,
  ...changes,
})

export const received = (view: WatchedParticipants) =>
  AppMessage.ReceivedParticipants({ conversation: view.conversation, view })

export const directedMessage = (changes: Partial<ParticipantMessage> = {}): ParticipantMessage => ({
  participant: reviewerId,
  inputId: firstInput,
  text: 'Check the diff',
  at: 1,
  state: 'Running',
  ...changes,
})

export const participantStory = (
  view: WatchedParticipants = participantView(),
  draft: Partial<ParticipantDraft> = {},
  threads: ReadonlyArray<ThreadSummary> = [reviewer, tester],
) =>
  Story.start(AppNoDeps, { selected: hostId }).given(
    (model) => ({
      ...model,
      participants: {
        ...initialParticipants({ [hostId]: { ...blankParticipantDraft, ...draft } }),
        watched: { conversation: hostId, view },
      },
      workerPanel: openedParticipants(model.workerPanel, hostId),
    }),
    {
      workspace: conversationWorkspace(...threads),
      thread: threadDetail(host),
    },
  )

export const participantScene = (
  view: WatchedParticipants,
  draft: Partial<ParticipantDraft> = {},
  threads: ReadonlyArray<ThreadSummary> = [reviewer, tester],
) =>
  HtmlScene.start(AppNoDeps, { selected: hostId }).given(
    (model) => ({
      ...model,
      participants: {
        ...initialParticipants({ [hostId]: { ...blankParticipantDraft, ...draft } }),
        watched: { conversation: hostId, view },
      },
      workerPanel: openedParticipants(model.workerPanel, hostId),
    }),
    {
      workspace: conversationWorkspace(...threads),
      thread: threadDetail(host),
    },
  )

export const restoredStory = (saved: SavedParticipantDraft) =>
  Story.start(AppNoDeps, { selected: hostId, initialParticipantDrafts: [saved] })
    .loaded('workspace', conversationWorkspace(reviewer))
    .loaded('thread', threadDetail(host))
