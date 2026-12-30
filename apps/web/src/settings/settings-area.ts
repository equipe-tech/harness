import { Schema } from 'effect'

export const SettingsArea = Schema.Literals([
  'Appearance',
  'Chat',
  'Notifications',
  'Terminal',
  'Providers',
  'Usage',
  'Models',
  'Threads',
  'Memory',
  'Projects',
  'Worktrees',
  'Git & GitHub',
  'Server',
  'Experimental',
  'Updates',
])

export type SettingsArea = typeof SettingsArea.Type

export const settingsGroups: ReadonlyArray<{
  readonly label: string
  readonly areas: ReadonlyArray<SettingsArea>
}> = [
  { label: 'You', areas: ['Appearance', 'Chat', 'Notifications', 'Terminal'] },
  { label: 'Agents', areas: ['Providers', 'Usage', 'Models', 'Threads', 'Memory'] },
  { label: 'Code', areas: ['Projects', 'Worktrees', 'Git & GitHub'] },
  { label: 'System', areas: ['Server', 'Experimental', 'Updates'] },
]
