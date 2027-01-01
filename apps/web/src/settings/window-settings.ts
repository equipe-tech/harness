import { Schema, Struct } from 'effect'

import { NotificationPreferences, Preferences } from './preferences.ts'

const image = Schema.NullOr(Schema.instanceOf(Blob))

export const windowSettings = {
  preferences: Preferences,
  backgroundImage: image,
  pendingPreferenceSaves: Schema.Natural,
  pendingAttentionSaves: Schema.Natural,
  preferencesSaved: Schema.Boolean,
}

export const windowActions = {
  ChangedPreferences: { preferences: Preferences },
  ChangedBackgroundImage: { image },
  SyncedNotifications: { notifications: NotificationPreferences },
  ReceivedWindowSettings: windowSettings,
}

const Settings = Schema.Struct(windowSettings)
const keys = Struct.keys(windowSettings)

export const windowSnapshot = (model: typeof Settings.Type) => Struct.pick(model, keys)
