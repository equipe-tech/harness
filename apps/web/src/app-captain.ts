import type { ThreadSummary } from '@harness/contracts/workspace-rpc'

import { startedChat } from './app-composer.ts'
import { AppDef } from './app-definition.ts'
import { newChatDraftUpdates } from './app-new-chat-drafts.ts'
import { blockedCaptain, listedThread } from './app-queries.ts'
import type { H, WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { pickedThread } from './app-thread-navigation.ts'
import { confirmButton, confirmDialog } from './components/ConfirmDialog.ts'
import { checkoutDefaults } from './settings/preferences.ts'
import { CaptainWorkEvents, CaptainWorkList } from './workspace/components/CaptainWorkList.ts'
import { idleArchiveChange, threadChangeFailureText } from './workspace/components/ThreadArchive.ts'
import { shownThreadPrompt, withoutPrompt } from './workspace/deletion-prompts.ts'
import { captainChatDraft } from './workspace/new-chat-draft.ts'
import { confirmedThreads } from './workspace/new-chat-state.ts'
import { captainBinding, hasOpenWork, knownWork } from './workspace/project-captain.ts'
import type { CaptainWorkResult } from './workspace/project-captain.ts'
import { connectedWorkspace } from './workspace/workspace-connection.ts'

export const captainUpdates = {
  OpenedCaptainChat: AppDef.update('OpenedCaptainChat', ($, { project }) => {
    const { newChatDraft, preferences } = $.model

    const draft = captainChatDraft(
      newChatDraft,
      project,
      captainBinding(confirmedThreads($.queries.workspace), project),
      checkoutDefaults(preferences),
    )

    return $.combine(
      ($) => $.evolve({ projectOptions: null }),
      ($) => startedChat($, AppMessage.StartedChat({ project })),
      ($) => newChatDraftUpdates.ChangedNewChatDraft($, AppMessage.ChangedNewChatDraft({ draft })),
    )
  }),
  OpenedCaptainThread: AppDef.update('OpenedCaptainThread', ($, { id }) => {
    const prompt = shownThreadPrompt($.model.deletions)

    return $.combine(
      ($) =>
        $.evolve({
          captainArchive: null,
          deletions: (prompts) => (prompt === null ? prompts : withoutPrompt(prompts, prompt.id)),
        }),
      ($) => pickedThread($, AppMessage.PickedThread({ id })),
    )
  }),
  ClosedCaptainArchive: AppDef.update('ClosedCaptainArchive', ($) =>
    $.evolve({ captainArchive: null }),
  ),
}

type Blocked = {
  readonly workspace: WorkspaceResult
  readonly captainWork: CaptainWorkResult
}

export const blockingWork = (h: H, model: AppModel, { workspace, captainWork }: Blocked) => {
  const captain = blockedCaptain(model, workspace)

  return captain === undefined
    ? undefined
    : {
        open: hasOpenWork(captainWork),
        claimed: knownWork(captainWork)?.length !== 0,
        list: CaptainWorkList(h, {
          key: `blocking-${captain.id}`,
          props: {
            id: captain.id,
            live: connectedWorkspace(workspace) !== undefined,
          },
          onEmit: CaptainWorkEvents.match({
            OpenedThread: ({ id }) => AppMessage.OpenedCaptainThread({ id }),
          }),
        }),
      }
}

type Work = ReturnType<typeof blockingWork>

const archiveText = (title = 'This thread', work: Work) =>
  work?.claimed
    ? {
        title: 'This captain has open work',
        description: `Cancel or discard it before you archive “${title}”.`,
      }
    : { title: 'Archive this thread?', description: `“${title}” is ready to archive.` }

const captainArchive = (h: H, captain: ThreadSummary | undefined, work: Work, busy: boolean) =>
  captain &&
  confirmButton(h, {
    label: 'Archive thread',
    confirmed: AppMessage.RequestedArchive({ id: captain.id }),
    disabled: work?.open === true,
    busy,
  })

export const captainArchiveDialog = (
  h: H,
  model: AppModel,
  workspace: WorkspaceResult,
  work: Work,
) => {
  const captain = listedThread(workspace, model.captainArchive)
  const { error, sending } = model.archives[captain?.id ?? ''] ?? idleArchiveChange

  return confirmDialog(h, {
    key: 'captain-archive',
    open: captain !== undefined && captain.archivedAt === undefined,
    closed: AppMessage.ClosedCaptainArchive(),
    ...archiveText(captain?.title, work),
    details: work && [work.list],
    error: error && threadChangeFailureText(error, 'archive'),
    action: captainArchive(h, captain, work, sending),
  })
}
