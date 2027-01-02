import { ThreadId } from '@harness/contracts/ids'
import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { workspaceQueries } from './app-queries.ts'
import { AppMessage, AppModel } from './app-state.ts'
import { Preferences } from './settings/preferences.ts'
import { windowActions } from './settings/window-settings.ts'
import {
  attentionEvents,
  EnvironmentDirectory,
  environmentActions,
} from './workspace/environment-directory.ts'
import { NewChatDraft } from './workspace/new-chat-draft.ts'
import { SavedDraft } from './workspace/saved-drafts.ts'
import { SavedRoomDraft } from './workspace/saved-room-drafts.ts'
import { ShellLayout } from './workspace/shell-layout.ts'

export const AppEvents = UiSchema.TaggedEnum({
  ...environmentActions,
  ...windowActions,
  ...attentionEvents,
  FlushedDrafts: { saved: Schema.Boolean },
})

export const AppDef = Html.component({
  name: 'App',
  props: Schema.Struct({
    selected: Schema.NullOr(ThreadId),
    desktop: Schema.optionalKey(Schema.Boolean),
    directory: Schema.optionalKey(EnvironmentDirectory),
    parked: Schema.optionalKey(Schema.Boolean),
    initialFocus: Schema.optionalKey(Schema.Boolean),
    initialPreferences: Schema.optionalKey(Preferences),
    initialBackground: Schema.optionalKey(Schema.NullOr(Schema.instanceOf(Blob))),
    initialNewChatDraft: Schema.optionalKey(Schema.NullOr(NewChatDraft)),
    initialGroupDrafts: Schema.optionalKey(Schema.Array(NewChatDraft)),
    initialDrafts: Schema.optionalKey(Schema.Array(SavedDraft)),
    initialRoomDrafts: Schema.optionalKey(Schema.Array(SavedRoomDraft)),
    initialLayout: Schema.optionalKey(Schema.NullOr(ShellLayout)),
  }),
  model: AppModel,
  message: AppMessage,
  events: AppEvents,
  queries: workspaceQueries,
})

const reader = AppDef.update(($) => $.model)

export type AppUpdate = Parameters<typeof reader>[0]

type Cases = typeof AppMessage.cases

type Handler<Tag extends keyof Cases, Result> = (
  $: AppUpdate,
  message: Cases[Tag]['Type'],
) => Result

export const dispatchAppUpdates = <Results extends Record<keyof Cases, unknown>>(handlers: {
  readonly [Tag in keyof Results]: Tag extends keyof Cases ? Handler<Tag, Results[Tag]> : never
}) => {
  const routes: { readonly [Tag in keyof Cases]: Handler<Tag, Results[Tag]> } = handlers

  return <Tag extends keyof Cases>(
    $: AppUpdate,
    message: Cases[Tag]['Type'] & { readonly _tag: Tag },
  ) => routes[message._tag]($, message)
}
