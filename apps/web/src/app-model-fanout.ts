import { Command } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { draftOf, shownKey } from './app-fanout-recovery.ts'
import { AnnounceFanout } from './app-fanout-toast.ts'
import { writeNewChat } from './app-new-chat-drafts.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { navigated, openedChat } from './app-thread-navigation.ts'
import { CreateThread } from './workspace/components/NewChat.ts'
import {
  failedStarts,
  fanoutAlertPrefix,
  fanoutKey,
  isStarting,
  unsentDraft,
} from './workspace/model-fanouts.ts'
import type { ModelFanoutRun } from './workspace/model-fanouts.ts'
import type { NewChatDraft } from './workspace/new-chat-draft.ts'

const withDraft = (
  { newChatRevision, groupDrafts }: AppModel,
  key: string | undefined,
  draft: NewChatDraft | null,
  save: 'Dirty' | 'Saving',
) => {
  if (key === undefined) {
    const revision = newChatRevision + 1

    return {
      revision,
      changes: { newChatDraft: draft, newChatRevision: revision, newChatSave: save },
    }
  }

  const revision = (groupDrafts[key]?.revision ?? 0) + 1

  return {
    revision,
    changes: { groupDrafts: { ...groupDrafts, [key]: { draft, revision, save, error: null } } },
  }
}

const resaved = (model: AppModel, key: string | undefined) =>
  withDraft(model, key, draftOf(model, key), 'Dirty').changes

const replaced = (fanouts: AppModel['fanouts'], run: ModelFanoutRun) =>
  fanouts.map((entry) => (entry.id === run.id ? run : entry))

const restoredRun = (model: AppModel, run: ModelFanoutRun) => ({
  ...withDraft(model, fanoutKey(run), unsentDraft(run), 'Dirty').changes,
  fanouts: replaced(model.fanouts, { ...run, restored: true }),
})

const canRestore = (model: AppModel, run: ModelFanoutRun) => {
  const key = fanoutKey(run)
  const { chatProject } = model

  return (
    draftOf(model, key) === null &&
    (key !== shownKey(model) || chatProject === null || chatProject === run.draft.project)
  )
}

const submittedFanout = AppDef.update('SubmittedFanout', ($, { start, draft, starts }) => {
  const [first] = starts

  if (start !== $.model.chatStart || first === undefined) {
    return $.model
  }

  const { inputId: id } = first.request
  const key = fanoutKey({ draft })
  const { revision, changes } = withDraft($.model, key, null, 'Saving')

  const run = {
    id,
    draft,
    restored: false,
    starts: starts.map((entry) => ({ ...entry, outcome: 'Starting' as const })),
  }

  return $.evolve({
    ...changes,
    announcesFanouts: true,
    fanouts: (fanouts) => [
      ...fanouts.filter((entry) => !entry.restored || fanoutKey(entry) !== key),
      run,
    ],
  }).run(
    writeNewChat(draft, revision, key),
    ...starts.map(({ request }) =>
      CreateThread.make(request).pipe(
        Command.match({
          onSuccess: () =>
            AppMessage.SettledFanoutStart({ id, inputId: request.inputId, outcome: 'Started' }),
          onFailure: ({ reason }) =>
            AppMessage.SettledFanoutStart({ id, inputId: request.inputId, outcome: reason }),
        }),
      ),
    ),
  )
})

const startedToast = (id: string, started: number) =>
  AnnounceFanout.make({
    key: `${fanoutAlertPrefix}${id}:started`,
    title: `Started ${started} ${started === 1 ? 'thread' : 'threads'} in background`,
    type: 'started',
  })

const unsentToast = (id: string, run: ModelFanoutRun) =>
  AnnounceFanout.make({
    key: `${fanoutAlertPrefix}${id}`,
    title: `Could not start ${failedStarts(run)
      .map(({ name }) => name)
      .join(', ')}`,
    type: 'unsent',
  })

const settledRun = AppDef.update('SettledFanoutStart', ($, { id }) => {
  const run = $.model.fanouts.find((entry) => entry.id === id)

  if (run === undefined || isStarting(run)) {
    return $.model
  }

  const key = fanoutKey(run)
  const failed = failedStarts(run)
  const started = run.starts.length - failed.length
  const toasts = started > 0 ? [startedToast(id, started).pipe(Command.asNoop)] : []

  if (failed.length === 0) {
    return $.evolve({ fanouts: (fanouts) => fanouts.filter((entry) => entry.id !== id) }).run(
      ...toasts,
    )
  }

  const restores = canRestore($.model, run)
  const shown = $.model.composing && key === shownKey($.model)

  return $.evolve({
    ...(restores && restoredRun($.model, run)),
    ...(restores && key === shownKey($.model) && { chatStart: $.model.chatStart + 1 }),
  }).run(...toasts, ...(shown ? [] : [unsentToast(id, run).pipe(Command.asNoop)]))
})

const settledFanoutStart = AppDef.update('SettledFanoutStart', ($, event) => {
  const { id, inputId, outcome } = event
  const run = $.model.fanouts.find((entry) => entry.id === id)

  if (run === undefined) {
    return $.model
  }

  const starts = run.starts.map((entry) =>
    entry.request.inputId === inputId ? { ...entry, outcome } : entry,
  )

  return $.combine(
    ($) =>
      $.evolve({
        ...resaved($.model, fanoutKey(run)),
        fanouts: replaced($.model.fanouts, { ...run, starts }),
      }),
    ($) => settledRun($, event),
  )
})

const restoredFanout = AppDef.update('RestoredFanout', ($, { id }) => {
  const run = $.model.fanouts.find((entry) => entry.id === id)

  if (run === undefined || isStarting(run)) {
    return $.model
  }

  const { project, group } = run.draft
  const restores = !run.restored && draftOf($.model, fanoutKey(run)) === null

  return $.evolve({
    ...(restores && restoredRun($.model, run)),
    ...openedChat($.queries, project ?? undefined, true),
    ...navigated,
    chatGroup: group ?? null,
  })
})

const discardedFanout = AppDef.update('DiscardedFanout', ($, { id }) => {
  const run = $.model.fanouts.find((entry) => entry.id === id)

  return run === undefined || isStarting(run)
    ? $.model
    : $.evolve({
        ...resaved($.model, fanoutKey(run)),
        fanouts: $.model.fanouts.filter((entry) => entry.id !== id),
      })
})

export const dismissedFanoutToast = AppDef.update('DismissedAlert', ($, { key }) =>
  $.run(Command.interrupt(AnnounceFanout, { key })),
)

export const openedFanoutToast = AppDef.update('OpenedAlert', ($, { key }) => {
  const run = $.model.fanouts.find(({ id }) => key === `${fanoutAlertPrefix}${id}`)

  return $.combine(
    ($) => $.run(Command.interrupt(AnnounceFanout, { key })),
    ($) =>
      run === undefined ? $.model : restoredFanout($, AppMessage.RestoredFanout({ id: run.id })),
  )
})

export const fanoutUpdates = {
  SubmittedFanout: submittedFanout,
  SettledFanoutStart: settledFanoutStart,
  RestoredFanout: restoredFanout,
  DiscardedFanout: discardedFanout,
}
