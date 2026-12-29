import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { UiSchema } from 'effect/ui'
import type { Html } from 'effect/ui/html'

export const SettingSave = UiSchema.TaggedEnum({
  Idle: {},
  Saving: {},
  Saved: {},
  Failed: { reason: WorkspaceError.fields.reason },
})

type SettingSave = typeof SettingSave.Type

type SaveFeedback = {
  readonly subject: string
  readonly save: SettingSave
  readonly live: boolean
  readonly refreshing: boolean
}

type SaveHeader = SaveFeedback & {
  readonly id: string
  readonly title: string
}

const feedback = ({ save, live, refreshing, subject }: SaveFeedback) => {
  if (refreshing && (save._tag === 'Idle' || save._tag === 'Saved')) {
    return `Refreshing ${subject}…`
  }

  switch (save._tag) {
    case 'Idle':
      return live ? '' : 'Read-only'
    case 'Saving':
      return 'Saving…'
    case 'Saved':
      return 'Saved'
    case 'Failed':
      return save.reason === 'ReadOnly'
        ? 'This workspace is read-only.'
        : `Could not save ${subject}. Try again.`
  }
}

export const canEditSetting = (live: boolean, save: SettingSave, refreshing: boolean) =>
  live && save._tag !== 'Saving' && !refreshing

export const settingFeedback = <M>(h: Html.H<M>, saving: SaveFeedback) => {
  const failed = saving.save._tag === 'Failed'

  return h.span
    .class(failed ? 'settings-row-error' : 'settings-row-detail')
    .attr('role', failed ? 'alert' : 'status')
    .children(feedback(saving))
}

export const savedSettingHeader = <M>(h: Html.H<M>, header: SaveHeader) =>
  h.div
    .class('settings-section-header')
    .children(
      h.h2.class('settings-section-title').attr('id', header.id).children(header.title),
      settingFeedback(h, header),
    )

export const unloadedSettings = <M>(h: Html.H<M>, subject: string, failed: boolean) =>
  h.p
    .class(failed ? 'settings-row-error' : 'settings-row-detail')
    .attr('role', failed ? 'alert' : 'status')
    .children(failed ? `Could not load ${subject}. Refresh to try again.` : `Loading ${subject}…`)
