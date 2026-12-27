import { Schema } from 'effect'

export const SettingsArea = Schema.Literals([
  'Appearance',
  'Notifications',
  'Composer',
  'Terminal',
  'Providers',
  'Default models',
  'Memory',
  'Git & GitHub',
  'Projects',
  'Threads',
  'Storage',
  'Usage',
  'Server',
  'Updates',
])

export type SettingsArea = typeof SettingsArea.Type

export const settingsGroups: ReadonlyArray<{
  readonly label: string
  readonly areas: ReadonlyArray<SettingsArea>
}> = [
  { label: 'You', areas: ['Appearance', 'Notifications', 'Composer', 'Terminal'] },
  { label: 'Agents', areas: ['Providers', 'Default models', 'Memory', 'Git & GitHub'] },
  { label: 'Workspace', areas: ['Projects', 'Threads', 'Storage', 'Usage', 'Server', 'Updates'] },
]
