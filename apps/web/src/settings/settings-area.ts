import { Schema } from 'effect'

export const SettingsArea = Schema.Literals([
  'Appearance',
  'Notifications',
  'Providers',
  'Threads',
  'Usage',
])

export type SettingsArea = typeof SettingsArea.Type

export const settingsGroups: ReadonlyArray<{
  readonly label: string
  readonly areas: ReadonlyArray<SettingsArea>
}> = [
  { label: 'You', areas: ['Appearance', 'Notifications'] },
  { label: 'Agents', areas: ['Providers'] },
  { label: 'Workspace', areas: ['Threads', 'Usage'] },
]
