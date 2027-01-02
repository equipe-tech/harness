import type { InputId } from '@harness/contracts/ids'
import { Record, Struct } from 'effect'
import { Command } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import type { AppUpdate } from './app-definition.ts'
import { missingGroup } from './app-group-draft-recovery.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { appointCaptain, refusedDraft } from './workspace/captain-chat.ts'
import { CreateThread } from './workspace/components/NewChat.ts'
import { editorIsFree, groupDraftKey } from './workspace/new-chat-draft.ts'
import type { NewChatDraft } from './workspace/new-chat-draft.ts'
import { discardGroupDraft, saveCaptainDraft, saveNewChatDraft } from './workspace/saved-drafts.ts'
import { GlideComposer } from './workspace/send-glide.ts'
import { submittedMessage } from './workspace/thread-draft.ts'

const writeNewChat = (draft: AppModel['newChatDraft'], revision: number, key?: string) => {
  const receipt = { revision, ...(key !== undefined && { key }) }

  return saveNewChatDraft(draft, key).pipe(
    Command.match({
      onSuccess: () => AppMessage.SettledNewChatSave({ ...receipt, saved: true }),
      onFailure: () => AppMessage.SettledNewChatSave({ ...receipt, saved: false }),
    }),
  )
}

const discardDraft = (key: string, revision: number) =>
  discardGroupDraft(key).pipe(
    Command.match({
      onSuccess: () => AppMessage.SettledNewChatSave({ key, revision, saved: true }),
      onFailure: (failure) =>
        AppMessage.SettledNewChatSave({
          key,
          revision,
          saved: false,
          ...(failure === 'NewerKept' && { newerKept: true }),
        }),
    }),
  )

const staleStart = (start: number | undefined, current: number) =>
  start !== undefined && start !== current

const matchesTarget = (draft: AppModel['newChatDraft'], { chatGroup, chatProject }: AppModel) =>
  draft === null ||
  (chatGroup === null
    ? draft.group === undefined
    : draft.group === chatGroup && draft.project === chatProject)

const changedNewChatDraft = AppDef.update('ChangedNewChatDraft', ($, { draft, start }) => {
  const { chatStart, chatGroup, chatProject, groupDrafts } = $.model

  if (staleStart(start, chatStart) || !matchesTarget(draft, $.model)) {
    return $.model
  }

  if (chatGroup === null) {
    return $.evolve({
      chatProject: draft?.project ?? chatProject,
      newChatDraft: draft && Struct.omit(draft, ['failure']),
      newChatRevision: (revision) => revision + 1,
      newChatSave: 'Dirty',
    })
  }

  if (!chatProject) {
    return $.model
  }

  const key = groupDraftKey(chatProject, chatGroup)
  const entry = groupDrafts[key]
  const revision = entry === undefined ? 1 : entry.revision + 1

  return $.evolve({
    groupDrafts: { ...groupDrafts, [key]: { draft, revision, save: 'Dirty', error: null } },
  })
})

const submittedGroupChat = AppDef.update('SubmittedChat', ($, { inputId, request, starting }) => {
  const { chatProject, chatGroup, groupDrafts } = $.model

  if (
    !request ||
    request.group !== chatGroup ||
    request.project !== chatProject ||
    request.inputId !== inputId
  ) {
    return $.model
  }

  const key = groupDraftKey(chatProject, chatGroup)
  const entry = groupDrafts[key]

  if (!entry?.draft || entry.draft.message.text !== request.text) {
    return $.model
  }

  const revision = entry.revision + 1
  const draft = { ...entry.draft, submitted: request }
  const pending = submittedMessage(request, draft.images)

  return $.evolve({
    composing: true,
    inboxOpen: false,
    creating: inputId,
    starting: starting ?? null,
    groupDrafts: { ...groupDrafts, [key]: { draft: null, revision, save: 'Saving', error: null } },
  }).run(
    ...(starting ? [GlideComposer.make({ input: inputId })] : []),
    writeNewChat(draft, revision, key),
    CreateThread.make(request).pipe(
      Command.match({
        onSuccess: (id) => AppMessage.CreatedThread({ id, pending, submitted: { key, revision } }),
        onFailure: ({ reason }) => AppMessage.RejectedGroupChat({ draft, revision, reason }),
      }),
    ),
  )
})

const submittedPlainChat = AppDef.update('SubmittedChat', ($, { inputId, starting }) => {
  const { newChatDraft, newChatRevision } = $.model
  const revision = newChatRevision + 1

  return $.evolve({
    composing: true,
    inboxOpen: false,
    creating: inputId,
    starting: starting ?? null,
    newChatDraft: null,
    newChatRevision: revision,
    newChatSave: newChatDraft ? 'Saving' : 'Saved',
  }).run(
    ...(starting ? [GlideComposer.make({ input: inputId })] : []),
    ...(newChatDraft ? [writeNewChat(null, revision)] : []),
  )
})

const submittedCaptain = AppDef.update('SubmittedChat', ($, { inputId, request, starting }) => {
  const { newChatDraft, newChatRevision, appointments } = $.model

  if (!request || !newChatDraft) {
    return $.model
  }

  const revision = newChatRevision + 1
  const draft = { ...Struct.omit(newChatDraft, ['failure']), submitted: request }
  const settled = (saved: boolean) => AppMessage.SettledCaptainSave({ inputId, saved })

  return $.evolve({
    composing: true,
    inboxOpen: false,
    creating: inputId,
    starting: starting ?? null,
    newChatDraft: null,
    newChatRevision: revision,
    newChatSave: 'Saved',
    appointments: { ...appointments, [inputId]: { draft, revision, save: 'Saving' } },
  }).run(
    ...(starting ? [GlideComposer.make({ input: inputId })] : []),
    saveCaptainDraft(draft).pipe(
      Command.match({ onSuccess: () => settled(true), onFailure: () => settled(false) }),
    ),
  )
})

export const settledCaptainSave = AppDef.update('SettledCaptainSave', ($, { inputId, saved }) => {
  const { appointments } = $.model
  const entry = appointments[inputId]

  if (!entry?.draft.submitted) {
    return $.model
  }

  const { submitted, images } = entry.draft
  const pending = submittedMessage(submitted, images)

  return $.evolve({
    appointments: { ...appointments, [inputId]: { ...entry, save: saved ? 'Saved' : 'Failed' } },
  }).run(
    appointCaptain(submitted).pipe(
      Command.match({
        onSuccess: (id) => AppMessage.CreatedThread({ id, pending }),
        onFailure: ({ reason }) => AppMessage.RejectedCaptain({ inputId, reason }),
      }),
    ),
  )
})

const returnedCaptain = ($: AppUpdate, inputId: string, draft: NewChatDraft) => {
  const revision = $.model.newChatRevision + 1

  const settled = (saved: boolean) => AppMessage.SettledNewChatSave({ revision, saved })

  return $.evolve({
    chatStart: (start) => ($.model.chatGroup === null ? start + 1 : start),
    appointments: Record.remove(inputId),
    newChatDraft: draft,
    newChatRevision: revision,
    newChatSave: 'Saving',
  }).run(
    saveCaptainDraft(draft).pipe(
      Command.match({ onSuccess: () => settled(true), onFailure: () => settled(false) }),
    ),
  )
}

const rejectedCaptain = AppDef.update('RejectedCaptain', ($, { inputId, reason }) => {
  const { appointments, creating, chatGroup, chatProject, newChatRevision } = $.model
  const entry = appointments[inputId]

  if (!entry) {
    return $.model
  }

  const draft = refusedDraft(entry.draft, reason)
  const elsewhere = chatGroup === null && chatProject !== null && chatProject !== draft.project
  const current = entry.revision === newChatRevision

  return $.combine(
    ($) => $.evolve({ creating: creating === inputId ? null : creating }),
    ($) =>
      current && !elsewhere
        ? returnedCaptain($, inputId, draft)
        : $.evolve({
            appointments: {
              ...appointments,
              [inputId]: { ...entry, draft, save: current ? entry.save : 'Failed' },
            },
          }),
  )
})

const reopenedCaptain = AppDef.update('ReopenedCaptain', ($, { inputId }) => {
  const { appointments, newChatDraft } = $.model
  const draft = appointments[inputId]?.draft

  return draft?.failure && editorIsFree(newChatDraft)
    ? $.combine(
        ($) => $.evolve({ chatGroup: null, chatProject: draft.project }),
        ($) => returnedCaptain($, inputId, draft),
      )
    : $.model
})

const submittedChat = AppDef.update('SubmittedChat', ($, event) => {
  const { request, start } = event
  const { chatStart, chatGroup } = $.model

  if (staleStart(start, chatStart)) {
    return $.model
  }

  if (chatGroup !== null || request?.group !== undefined) {
    return submittedGroupChat($, event)
  }

  return request === undefined ? submittedPlainChat($, event) : submittedCaptain($, event)
})

const acceptedCaptain = ($: AppUpdate, inputId: InputId, submitted: number) => {
  const { newChatRevision } = $.model
  const appointments = Record.remove($.model.appointments, inputId)

  return newChatRevision === submitted
    ? $.evolve({
        appointments,
        newChatRevision: submitted + 1,
        newChatSave: 'Saving',
      }).run(writeNewChat(null, submitted + 1))
    : $.evolve({ appointments })
}

export const acceptedChat = AppDef.update('CreatedThread', ($, { submitted, pending }) => {
  const { groupDrafts, appointments } = $.model
  const appointment = appointments[pending.inputId]

  if (appointment) {
    return acceptedCaptain($, pending.inputId, appointment.revision)
  }

  const entry = submitted && groupDrafts[submitted.key]

  if (!entry || entry.revision !== submitted.revision) {
    return $.model
  }

  const { key } = submitted
  const revision = entry.revision + 1

  return $.evolve({
    groupDrafts: { ...groupDrafts, [key]: { ...entry, revision, save: 'Saving' } },
  }).run(writeNewChat(null, revision, key))
})

const rejectedGroupChat = AppDef.update('RejectedGroupChat', ($, { draft, revision, reason }) => {
  const { project, group, submitted } = draft
  const { groupDrafts, chatProject, chatGroup, creating } = $.model

  if (!project || !group || !submitted) {
    return $.model
  }

  const key = groupDraftKey(project, group)

  if (groupDrafts[key]?.revision !== revision) {
    return $.model
  }

  return $.evolve({
    creating: creating === submitted.inputId ? null : creating,
    chatStart: (start) => (project === chatProject && group === chatGroup ? start + 1 : start),
    groupDrafts: {
      ...groupDrafts,
      [key]: { draft, revision: revision + 1, save: 'Dirty', error: reason },
    },
  })
})

const discardedGroupDraft = AppDef.update(
  'DiscardedGroupDraft',
  ($, { project, group, revision }) => {
    const { chatProject, chatGroup, groupDrafts } = $.model
    const key = groupDraftKey(project, group)
    const entry = groupDrafts[key]

    if (
      project !== chatProject ||
      group !== chatGroup ||
      !entry?.draft ||
      entry.revision !== revision ||
      entry.save === 'Discarding' ||
      !missingGroup($.queries.workspace, project, group)
    ) {
      return $.model
    }

    return $.evolve({
      groupDrafts: {
        ...groupDrafts,
        [key]: { ...entry, revision: revision + 1, save: 'Discarding' },
      },
    }).run(discardDraft(key, revision + 1))
  },
)

export const settledNewChatSave = AppDef.update('SettledNewChatSave', ($, event) => {
  const { revision, saved, key, newerKept } = event
  const save = saved ? 'Saved' : 'Failed'

  if (key === undefined) {
    return $.model.newChatRevision === revision ? $.evolve({ newChatSave: save }) : $.model
  }

  const { groupDrafts } = $.model
  const entry = groupDrafts[key]

  if (entry?.revision !== revision) {
    return $.model
  }

  if (entry.save !== 'Discarding') {
    return $.evolve({ groupDrafts: { ...groupDrafts, [key]: { ...entry, save } } })
  }

  if (!saved) {
    const kept = newerKept ? 'NewerKept' : 'DiscardFailed'

    return $.evolve({ groupDrafts: { ...groupDrafts, [key]: { ...entry, save: kept } } })
  }

  const active = matchesTarget(entry.draft, $.model)

  return $.evolve({
    groupDrafts: { ...groupDrafts, [key]: { draft: null, revision, save: 'Saved', error: null } },
    ...(active && { chatProject: null, chatGroup: null, chatStart: $.model.chatStart + 1 }),
  })
})

export const newChatDraftUpdates = {
  SubmittedChat: submittedChat,
  ChangedNewChatDraft: changedNewChatDraft,
  DiscardedGroupDraft: discardedGroupDraft,
  RejectedGroupChat: rejectedGroupChat,
  RejectedCaptain: rejectedCaptain,
  ReopenedCaptain: reopenedCaptain,
  DismissedCaptain: AppDef.update('DismissedCaptain', ($, { inputId }) =>
    $.evolve({ appointments: Record.remove(inputId) }),
  ),
}

export const saveChatDrafts = AppDef.update(($) => {
  const { newChatDraft, newChatSave, newChatRevision, groupDrafts } = $.model

  const writes = Record.toEntries(groupDrafts).flatMap(([key, entry]) =>
    entry.save === 'Dirty' ? [writeNewChat(entry.draft, entry.revision, key)] : [],
  )

  return $.evolve({
    newChatSave: newChatSave === 'Dirty' ? 'Saving' : newChatSave,
    groupDrafts:
      writes.length === 0
        ? groupDrafts
        : Record.map(groupDrafts, (entry) =>
            entry.save === 'Dirty' ? { ...entry, save: 'Saving' as const } : entry,
          ),
  }).run(
    ...(newChatSave === 'Dirty' ? [writeNewChat(newChatDraft, newChatRevision)] : []),
    ...writes,
  )
})
