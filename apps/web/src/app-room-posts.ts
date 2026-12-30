import type { RoomFailure, RoomPost, RoomPostId } from '@harness/contracts/room'
import { Array as Arr, Equal, Record } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component } from 'effect/ui'
import { HtmlCommand } from 'effect/ui/html'

import { AppDef } from './app-definition.ts'
import { saveRoomEditor, settledRoomSave } from './app-saved-drafts.ts'
import { AppMessage } from './app-state.ts'
import { enteredRow, hasDrawerChoice } from './workspace/components/ComposerDrawer.ts'
import { RoomHeading } from './workspace/components/RoomPanel.ts'
import { roomPostActionKey } from './workspace/components/RoomPostRow.ts'
import {
  closedTrigger,
  dismissedTrigger,
  highlightedRow,
  withTriggerChip,
} from './workspace/composer-trigger.ts'
import type { Trigger } from './workspace/composer-trigger.ts'
import { CheckRoomPost, PostToRoom } from './workspace/room-commands.ts'
import {
  blankRoomDraft,
  provesMissing,
  rebaseRoomEdit,
  reopenedMessage,
  roomAccess,
  roomDraftCheck,
  roomEdit,
  roomMarks,
  roomTrigger,
} from './workspace/room-draft.ts'
import { activeRoomResends, savedRoomPost } from './workspace/room-log-rows.ts'
import { roomMembers } from './workspace/room-members.ts'
import { roomDrawer } from './workspace/room-mentions.ts'
import { onScreenRoom, roomKey } from './workspace/room-panel.ts'
import type { RoomDraft, RoomPanel } from './workspace/room-panel.ts'
import { savedRoomDraft, SaveRoomDraft } from './workspace/saved-room-drafts.ts'

type Update = Parameters<typeof caughtUp>[0]

type Outgoing = NonNullable<RoomDraft['outgoing']>

type Post = { readonly key: string; readonly post: RoomPostId }

const current = ({ model, queries }: Update, key: string, allowReadOnly = false) => {
  const target = onScreenRoom(model)
  const { workspace } = queries
  const access = roomAccess(queries)

  if (
    !target ||
    roomKey(target) !== key ||
    !AsyncResult.isSuccess(workspace) ||
    !access.visible ||
    (access.readOnly && !allowReadOnly)
  ) {
    return undefined
  }

  const members = roomMembers(workspace.value.threads, target, model.archives)
  const draft = model.rooms.drafts[key] ?? blankRoomDraft

  return { target, key, draft, members, live: access.live }
}

type Editor = NonNullable<ReturnType<typeof current>>

const updateDraft = (rooms: RoomPanel, key: string, draft: RoomDraft) => ({
  ...rooms,
  drafts: { ...rooms.drafts, [key]: draft },
})

const edited = (
  $: Update,
  { key, draft }: Editor,
  message: RoomDraft['message'],
  trigger: Trigger,
  cut = false,
) =>
  $.evolve({
    rooms: (rooms) => ({
      ...updateDraft(rooms, key, { ...draft, message, trigger, cut }),
      unsaved: message === draft.message ? rooms.unsaved : Arr.union(rooms.unsaved, [key]),
    }),
  })

const moved = ($: Update, editor: Editor, trigger: Trigger) =>
  trigger === editor.draft.trigger
    ? $.model
    : edited($, editor, editor.draft.message, trigger, editor.draft.cut)

const drawer = ({ key, draft, members }: Editor) => roomDrawer(key, draft, members)

const picked = (
  $: Update,
  editor: Editor,
  choice: typeof AppMessage.cases.PickedRoomMention.Type,
) => {
  const { draft } = editor

  if (draft.trigger._tag !== 'Open') {
    return $.model
  }

  const message = withTriggerChip(draft.message, draft.trigger, choice)

  return edited($, editor, message, closedTrigger)
}

const saving = (rooms: RoomPanel, key: string, draft: RoomDraft) => ({
  ...updateDraft(rooms, key, draft),
  saving: rooms.saving + 1,
  unsaved: Arr.difference(rooms.unsaved, [key]),
})

const submit = ($: Update, editor: Editor, post: RoomPostId) => {
  const { key, draft, members, live, target } = editor
  const { message } = draft

  if (!live || draft.outgoing || !roomDraftCheck(message, members).valid) {
    return $.model
  }

  const next: RoomDraft = {
    ...blankRoomDraft,
    outgoing: {
      request: { ...target, post, text: message.text, mentions: roomMarks(message) },
      since: live.total,
      message,
      status: 'Saving',
      unconfirmed: false,
      reason: null,
    },
  }

  const recorded = (saved: boolean) => AppMessage.SavedRoomPost({ key, post, saved })

  return $.evolve({ rooms: (rooms) => saving(rooms, key, next) }).run(
    SaveRoomDraft.make(savedRoomDraft(key, next)).pipe(
      Command.match({ onSuccess: () => recorded(true), onFailure: () => recorded(false) }),
    ),
  )
}

const submitted = AppDef.update('SubmittedRoomPost', ($, { key, post }) => {
  const editor = current($, key)

  return editor ? submit($, editor, post) : $.model
})

const entered = AppDef.update('EnteredRoomDraft', ($, { key, post, shown }) => {
  const editor = current($, key)

  if (!editor) {
    return $.model
  }

  const open = drawer(editor)
  const row = open && enteredRow(open, shown)

  if (row === 'Wait') {
    return $.model
  }

  return row?._tag === 'PickedRoomMention' ? picked($, editor, row) : submit($, editor, post)
})

const outgoingDraft = ($: Update, { key, post }: Post) => {
  const draft = $.model.rooms.drafts[key]
  const outgoing = draft?.outgoing

  return draft && outgoing?.request.post === post ? { ...draft, outgoing } : undefined
}

type Pending = NonNullable<ReturnType<typeof outgoingDraft>>

const send = ($: Update, key: string, draft: Pending) => {
  const { outgoing } = draft
  const { request } = outgoing
  const next: RoomDraft = { ...draft, outgoing: { ...outgoing, status: 'Sending', reason: null } }

  return $.evolve({ rooms: (rooms) => updateDraft(rooms, key, next) }).run(
    PostToRoom.make(request).pipe(
      Command.match({
        onSuccess: (post) => AppMessage.AcceptedRoomPost({ key, post }),
        onFailure: (reason) => AppMessage.RejectedRoomPost({ key, post: request.post, reason }),
      }),
    ),
  )
}

const recorded = AppDef.update('SavedRoomPost', ($, event) => {
  const draft = outgoingDraft($, event)

  return draft?.outgoing.status === 'Saving' ? send($, event.key, draft) : $.model
})

const settle = ($: Update, key: string, next: RoomDraft, post?: RoomPost) =>
  $.evolve({
    rooms: (rooms) => {
      const saved = saving(rooms, key, next)
      const accepted = rooms.accepted[key] ?? []

      return !post || accepted.some(({ id }) => id === post.id)
        ? saved
        : { ...saved, accepted: { ...rooms.accepted, [key]: [...accepted, post] } }
    },
  }).run(saveRoomEditor(key, next))

const confirmed = ($: Update, event: Post, receipt?: RoomPost) => {
  const draft = outgoingDraft($, event)

  return draft ? settle($, event.key, { ...draft, outgoing: null }, receipt) : $.model
}

const caughtUp = AppDef.update('CaughtUpRoom', ($, { key, total }) => {
  const { rooms } = $.model
  const posts = rooms.accepted[key] ?? []
  const kept = posts.filter(({ sequence }) => total !== null && sequence > total)
  const older = total === null && rooms.older?.key === key ? null : rooms.older

  if (kept.length === posts.length && older === rooms.older) {
    return $.model
  }

  const accepted = kept.length
    ? { ...rooms.accepted, [key]: kept }
    : Record.remove(rooms.accepted, key)

  return $.evolve({ rooms: { ...rooms, older, accepted } })
})

const uncertain = (reason: RoomFailure) =>
  reason.reason === 'Unavailable' || reason.reason === 'Busy'

const unconfirmed = (outgoing: Outgoing, reason: RoomFailure) =>
  uncertain(reason) ||
  (outgoing.unconfirmed && reason._tag !== 'RoomError' && reason.reason !== 'InvalidInput')

const rejected = AppDef.update('RejectedRoomPost', ($, event) => {
  const draft = outgoingDraft($, event)

  if (draft?.outgoing.status !== 'Sending') {
    return $.model
  }

  const { key, post, reason } = event
  const { outgoing } = draft
  const { project, group } = outgoing.request

  const failed: RoomDraft = {
    ...draft,
    outgoing: { ...outgoing, status: 'Failed', reason, unconfirmed: unconfirmed(outgoing, reason) },
  }

  const next = $.evolve({ rooms: (rooms) => updateDraft(rooms, key, failed) })

  return uncertain(reason)
    ? next.run(
        CheckRoomPost.make({ project, group }).pipe(
          Command.match({
            onSuccess: (page) => AppMessage.CheckedRoomPost({ key, post, page }),
            onFailure: () => AppMessage.CheckedRoomPost({ key, post, page: null }),
          }),
        ),
      )
    : next
})

const missing = ($: Update, key: string, draft: Pending) => {
  const { outgoing } = draft

  return outgoing.status === 'Failed' && outgoing.unconfirmed
    ? $.evolve({
        rooms: (rooms) =>
          updateDraft(rooms, key, {
            ...draft,
            outgoing: { ...outgoing, unconfirmed: false },
          }),
      })
    : $.model
}

const checked = AppDef.update('CheckedRoomPost', ($, event) => {
  const draft = outgoingDraft($, event)
  const { page, post, key } = event

  if (!page || !draft) {
    return $.model
  }

  const found = page.posts.find(({ id }) => id === post)

  if (found) {
    return confirmed($, event, found)
  }

  return provesMissing(page, draft.outgoing.since) ? missing($, key, draft) : $.model
})

const afterResolution = ($: Update, post: RoomPostId, edit: boolean) => {
  const { workerPanel } = $.model

  if (workerPanel.focusedRow !== roomPostActionKey(post, edit)) {
    return $.model
  }

  const panel = { ...workerPanel, focusedRow: null }

  return roomAccess($.queries).readOnly
    ? $.evolve({ workerPanel: panel }).run(HtmlCommand.focus(RoomHeading, () => Component.noop))
    : $.evolve({ workerPanel: { ...panel, composer: 'Room', claimsFocus: true } })
}

const resolved = ($: Update, event: Post, edit: boolean) => {
  const draft = outgoingDraft($, event)

  if (
    draft?.outgoing.status !== 'Failed' ||
    draft.outgoing.unconfirmed ||
    !current($, event.key, !edit)
  ) {
    return $.model
  }

  const next = {
    ...draft,
    ...(edit && {
      message: reopenedMessage(draft.outgoing.message, draft.message),
      trigger: closedTrigger,
    }),
    outgoing: null,
  }

  return $.combine(
    ($) => settle($, event.key, next),
    ($) => afterResolution($, event.post, edit),
  )
}

const repeatable = (post: RoomPost, { members }: Editor) => {
  const { deliveries = [] } = post

  return (
    post.author._tag === 'User' &&
    !deliveries.some(({ state }) => state === 'Sending') &&
    deliveries.some(
      ({ state, reason, thread }) =>
        state === 'Question' ||
        (state === 'Failed' && reason !== 'Withdrawn') ||
        (state === 'Left' && members.some(({ id }) => id === thread)),
    )
  )
}

const resent = AppDef.update('ResentRoomPost', ($, { key, post }) => {
  const editor = current($, key)

  if (!editor?.live || $.model.rooms.resending) {
    return $.model
  }

  const saved = savedRoomPost($.model.rooms, { key, post }, editor.live)

  if (!saved || !repeatable(saved, editor)) {
    return $.model
  }

  const { deliveries = [] } = saved

  return $.evolve({
    rooms: (rooms) => ({
      ...rooms,
      resending: post,
      resends: [
        ...rooms.resends.filter((attempt) => attempt.post !== post),
        { key, post, error: null, deliveries },
      ],
    }),
  }).run(
    PostToRoom.make({
      ...editor.target,
      post,
      text: saved.text,
      mentions: saved.marks ?? [],
      resend: true,
    }).pipe(
      Command.match({
        onSuccess: () => AppMessage.SettledRoomResend({ key, post, error: null }),
        onFailure: (error) => AppMessage.SettledRoomResend({ key, post, error }),
      }),
    ),
  )
})

export const roomPostUpdates = {
  EditedRoomDraft: AppDef.update('EditedRoomDraft', ($, event) => {
    const editor = current($, event.key)
    const edit = editor && rebaseRoomEdit(editor.draft.outgoing, event)

    if (!editor || !edit) {
      return $.model
    }

    const next = roomEdit(editor.draft, edit.message, editor.members)

    return edited(
      $,
      editor,
      next,
      roomTrigger(editor.draft, edit.caret, next),
      event.rejected?.includes('TextTooLong'),
    )
  }),
  MovedRoomCaret: AppDef.update('MovedRoomCaret', ($, { key, caret, base }) => {
    const editor = current($, key)

    if (!editor || (editor.draft.outgoing && editor.draft.outgoing.request.post !== base)) {
      return $.model
    }

    return moved($, editor, roomTrigger(editor.draft, caret))
  }),
  HighlightedRoomRow: AppDef.update('HighlightedRoomRow', ($, { key, row, trigger }) => {
    const editor = current($, key)

    return editor &&
      Equal.equals(editor.draft.trigger, trigger) &&
      drawer(editor)?.rows.some((item) => item.key === row)
      ? moved($, editor, highlightedRow(trigger, row))
      : $.model
  }),
  ClosedRoomDrawer: AppDef.update('ClosedRoomDrawer', ($, { key, trigger }) => {
    const editor = current($, key)

    return editor && Equal.equals(editor.draft.trigger, trigger)
      ? moved($, editor, dismissedTrigger(trigger))
      : $.model
  }),
  PickedRoomMention: AppDef.update('PickedRoomMention', ($, choice) => {
    const editor = current($, choice.key)

    return editor && hasDrawerChoice(drawer(editor), choice) ? picked($, editor, choice) : $.model
  }),
  EnteredRoomDraft: entered,
  SubmittedRoomPost: submitted,
  SavedRoomPost: AppDef.update('SavedRoomPost', ($, { key, saved }) =>
    $.combine(recorded, settledRoomSave(key, saved)),
  ),
  AcceptedRoomPost: AppDef.update('AcceptedRoomPost', ($, { key, post }) =>
    confirmed($, { key, post: post.id }, post),
  ),
  RejectedRoomPost: rejected,
  CheckedRoomPost: checked,
  EchoedRoomPost: AppDef.update('EchoedRoomPost', ($, event) => confirmed($, event)),
  CaughtUpRoom: caughtUp,
  MissedRoomPost: AppDef.update('MissedRoomPost', ($, event) => {
    const draft = outgoingDraft($, event)

    return draft ? missing($, event.key, draft) : $.model
  }),
  RetriedRoomPost: AppDef.update('RetriedRoomPost', ($, event) => {
    const draft = outgoingDraft($, event)

    return draft?.outgoing.status === 'Failed' && current($, event.key)?.live
      ? send($, event.key, draft)
      : $.model
  }),
  ReopenedRoomPost: AppDef.update('ReopenedRoomPost', ($, event) => resolved($, event, true)),
  DiscardedRoomPost: AppDef.update('DiscardedRoomPost', ($, event) => resolved($, event, false)),
  ResentRoomPost: resent,
  SettledRoomResend: AppDef.update('SettledRoomResend', ($, { key, post, error }) => {
    const { rooms } = $.model

    if (rooms.resending !== post) {
      return $.model
    }

    const resends = rooms.resends.flatMap((attempt) => {
      if (attempt.key !== key || attempt.post !== post) {
        return [attempt]
      }

      return error ? [{ ...attempt, error }] : []
    })

    return $.evolve({ rooms: { ...rooms, resending: null, resends } })
  }),
  ExpiredRoomResends: AppDef.update('ExpiredRoomResends', ($) =>
    $.evolve({
      rooms: { ...$.model.rooms, resends: activeRoomResends($.model, $.queries) },
    }),
  ),
  SettledRoomDraftSave: AppDef.update('SettledRoomDraftSave', ($, { key, saved }) =>
    $.combine(settledRoomSave(key, saved)),
  ),
}
