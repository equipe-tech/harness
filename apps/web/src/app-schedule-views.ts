import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import type { H, WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { ScheduleButton } from './workspace/components/ScheduleDialog.ts'
import { ScheduledList } from './workspace/components/ScheduledList.ts'
import { SchedulePill } from './workspace/components/SchedulePill.ts'
import { submittedMentions } from './workspace/image-chips.ts'
import { asksBeside } from './workspace/side-command.ts'
import { blankDraft } from './workspace/thread-draft.ts'
import { isWorker } from './workspace/thread-summary.ts'

export const scheduleButton = (h: H, thread: ThreadDetail, state: AppModel) => {
  const { id } = thread
  const draft = state.drafts[id] ?? blankDraft

  if (state.sidebarNow === null || isWorker(thread) || draft.message.text.trim() === '') {
    return undefined
  }

  return h.div.class('schedule-button').children(
    ScheduleButton(h, {
      key: `schedule-${id}`,
      props: {
        thread: id,
        text: draft.message.text,
        mentions: submittedMentions(draft),
        images: draft.images.length > 0,
        disabled: draft.sending || asksBeside(thread, draft.message),
        now: state.sidebarNow,
      },
      onEmit: { Scheduled: ({ text }) => AppMessage.ScheduledDraft({ id, text }) },
    }),
  )
}

export const schedulePill = (h: H, { id }: ThreadDetail, state: AppModel, live: boolean) =>
  state.sidebarNow !== null &&
  SchedulePill(h, { key: `scheduled-${id}`, props: { thread: id, live, now: state.sidebarNow } })

export const scheduledPage = (h: H, workspace: WorkspaceResult, state: AppModel) => {
  const snapshot = AsyncResult.isSuccess(workspace) ? workspace.value : undefined

  return h.div.class('settings-page').children(
    h.h1.class('settings-title').children('Scheduled'),
    ScheduledList(h, {
      props: {
        live: snapshot?.preview === false,
        now: state.sidebarNow ?? 0,
        thread: null,
        titles: Object.fromEntries(snapshot?.threads.map(({ id, title }) => [id, title]) ?? []),
      },
    }),
  )
}
