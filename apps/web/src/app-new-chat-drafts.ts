import type { CreateThread as ThreadRequest } from '@harness/contracts/workspace-rpc'
import { Equal, Record } from 'effect'
import { Command } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { missingGroup } from './app-group-draft-recovery.ts'
import { openThread } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { CreateThread } from './workspace/components/NewChat.ts'
import { groupDraftKey, keepsStart, submittedStart } from './workspace/new-chat-draft.ts'
import { confirmsStart, pendingStarts } from './workspace/new-chat-start.ts'
import { discardGroupDraft, saveNewChatDraft } from './workspace/saved-drafts.ts'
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
  const { chatStart, chatGroup, chatProject, groupDrafts, newChatDraft } = $.model

  if (staleStart(start, chatStart) || !matchesTarget(draft, $.model)) {
    return $.model
  }

  if (chatGroup === null) {
    return $.evolve({
      chatProject: draft?.project ?? chatProject,
      newChatDraft: draft,
      newChatFailure: (failure) => (keepsStart(newChatDraft, draft) ? failure : null),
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

const sameGroupMessage = (
  draft: NonNullable<AppModel['newChatDraft']>,
  request: ThreadRequest,
  recover?: boolean,
) => (recover ? Equal.equals(draft.submitted, request) : draft.message.text === request.text)

const createInGroup = (request: ThreadRequest, recover?: boolean) =>
  CreateThread.make(recover ? { ...request, recover } : request)

const submittedGroupChat = AppDef.update(
  'SubmittedChat',
  ($, { inputId, request, starting, recover }) => {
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

    if (!entry?.draft || !sameGroupMessage(entry.draft, request, recover)) {
      return $.model
    }

    const revision = entry.revision + 1
    const draft = { ...entry.draft, ...submittedStart(request) }
    const pending = submittedMessage(request, draft.images)

    return $.evolve({
      composing: true,
      inboxOpen: false,
      creating: inputId,
      starting: starting ?? null,
      groupDrafts: {
        ...groupDrafts,
        [key]: { draft: null, revision, save: 'Saving', error: null },
      },
    }).run(
      ...(starting ? [GlideComposer.make({ input: inputId })] : []),
      writeNewChat(draft, revision, key),
      createInGroup(request, recover).pipe(
        Command.match({
          onSuccess: (id) =>
            AppMessage.CreatedThread({ id, pending, submitted: { key, revision } }),
          onFailure: ({ reason }) => AppMessage.RejectedGroupChat({ draft, revision, reason }),
        }),
      ),
    )
  },
)

const retainedStart = (
  draft: AppModel['newChatDraft'],
  starting: AppModel['starting'] | undefined,
) =>
  starting?.request.remoteProject && draft
    ? { ...draft, ...submittedStart(starting.request) }
    : null

const submittedChat = AppDef.update('SubmittedChat', ($, event) => {
  const { inputId, request, start, starting } = event
  const { chatStart, chatGroup, newChatDraft, newChatRevision } = $.model

  if (staleStart(start, chatStart)) {
    return $.model
  }

  if (chatGroup === null && request === undefined) {
    const revision = newChatRevision + 1

    const retained = retainedStart(newChatDraft, starting)

    return $.evolve({
      composing: true,
      inboxOpen: false,
      creating: inputId,
      starting: starting ?? null,
      newChatDraft: retained,
      newChatRevision: revision,
      newChatSave: newChatDraft ? 'Saving' : 'Saved',
    }).run(
      ...(starting ? [GlideComposer.make({ input: inputId })] : []),
      ...(newChatDraft ? [writeNewChat(retained, revision)] : []),
    )
  }

  return submittedGroupChat($, event)
})

export const acceptedChat = AppDef.update('CreatedThread', ($, { submitted, pending }) => {
  if (!submitted && $.model.newChatDraft?.submitted?.inputId === pending.inputId) {
    const revision = $.model.newChatRevision + 1

    return $.evolve({
      newChatDraft: null,
      newChatRevision: revision,
      newChatSave: 'Saving',
    }).run(writeNewChat(null, revision))
  }

  const { groupDrafts } = $.model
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

const confirmedStart = AppDef.update('ConfirmedStart', ($, { inputId, thread }) => {
  const detail = openThread($.queries.thread, thread)
  const start = pendingStarts($.model).find(({ request }) => request.inputId === inputId)

  if (!detail || !start || !confirmsStart(detail, start.request)) {
    return $.model
  }

  const { key } = start

  if (key === null) {
    const revision = $.model.newChatRevision + 1

    return $.evolve({
      newChatDraft: null,
      newChatFailure: null,
      newChatRevision: revision,
      newChatSave: 'Saving',
    }).run(writeNewChat(null, revision))
  }

  const { groupDrafts } = $.model
  const revision = (groupDrafts[key]?.revision ?? 0) + 1

  return $.evolve({
    groupDrafts: { ...groupDrafts, [key]: { draft: null, revision, save: 'Saving', error: null } },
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
  ConfirmedStart: confirmedStart,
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
