import { ThreadId } from '@harness/contracts/ids'
import { Schema } from 'effect'
import { Html } from 'effect/ui/html'

import { workspaceQueries } from './app-queries.ts'
import { AppMessage, AppModel } from './app-state.ts'
import { Preferences } from './settings/preferences.ts'

export const AppDef = Html.component({
  name: 'App',
  props: Schema.Struct({
    selected: Schema.NullOr(ThreadId),
    initialPreferences: Schema.optionalKey(Preferences),
    initialBackground: Schema.optionalKey(Schema.NullOr(Schema.instanceOf(Blob))),
  }),
  model: AppModel,
  message: AppMessage,
  queries: workspaceQueries,
})
