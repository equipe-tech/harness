import { backgroundLevels } from './background.ts'
import { SettingsArea } from './settings-area.ts'
import { terminalRanges } from './terminal-preferences.ts'
import { contrastRange } from './theme-library.ts'
import { opacityRange } from './window-appearance.ts'

export type SettingMatch = {
  readonly area: SettingsArea
  readonly title: string
  readonly target: string | null
}

type Entry = readonly [title: string, target: string, terms?: string, access?: 'LiveOnly']

const areaTerms: Record<SettingsArea, string> = {
  Appearance: 'look style interface',
  Chat: 'conversation composer message',
  Notifications: 'alerts',
  Terminal: 'shell console',
  Providers: 'accounts sign in out login codex claude chatgpt anthropic openai subscription',
  Usage: 'limits quota tokens cost spend history sidebar percentages',
  Models: 'llm ai',
  Threads: 'chats sessions',
  Memory: 'notes preferences decisions remember forget personal workers access',
  Projects: 'folders repositories rename remove',
  Worktrees: 'storage disk space checkout git',
  'Git & GitHub': 'gh cli account login permissions pull request api usage',
  Server: 'status port uptime cpu memory diagnostics',
  Experimental: 'beta preview labs',
  Updates: 'version release notes upgrade',
}

const rangeEntries = (
  prefix: string,
  ranges: Readonly<Record<string, { readonly label: string }>>,
  terms: string,
) => Object.entries(ranges).map(([key, { label }]): Entry => [label, `${prefix}-${key}`, terms])

const entries: Partial<Record<SettingsArea, ReadonlyArray<Entry>>> = {
  Appearance: [
    ['Theme', 'settings-theme', 'dark light mode night day system palette color scheme'],
    ['Custom themes', 'custom-themes', 'import json vs code'],
    ['Accent color', 'accent-color', 'highlight button'],
    [opacityRange.label, 'window-opacity', 'transparency glass translucent'],
    ['Edit and export', 'theme-tools', 'theme colors duplicate download'],
    [contrastRange.label, 'theme-contrast', 'accessibility legibility'],
    ['Background image', 'background-image', 'wallpaper picture photo'],
    ['Background effect', 'background-effect', 'grain vignette dither wallpaper'],
    ...rangeEntries('background', backgroundLevels, 'background wallpaper'),
    ['Reduce motion', 'reduce-motion', 'animation transition accessibility'],
    ['Dithering', 'settings-dithering', 'dots pattern usage bars'],
  ],
  Chat: [
    ['Chat width', 'chat-width', 'wide narrow column'],
    ['Work display', 'settings-work-display', 'summary recent full zen steps verbose detail'],
    ['Composer style', 'composer-style', 'rounded squared soft input'],
    ['Show skills in slash menu', 'skills-in-slash-menu', 'command'],
    ['Esc stops the running agent', 'escape-stops-run', 'escape cancel interrupt keyboard'],
  ],
  Notifications: [
    ['In-app notifications', 'in-app-notifications', 'toast alert'],
    ['System notifications', 'system-notifications', 'desktop browser push alert'],
    ['Completion sound', 'completion-sound', 'audio mute pulse signal chime ding'],
    ['Only when a thread needs attention', 'attention-only', 'quiet silence mute question'],
    ['System notification content', 'notification-content', 'privacy private preview lock screen'],
  ],
  Terminal: [
    ['Theme', 'terminal-theme', 'colors palette dracula nord solarized'],
    ['Font', 'terminal-font', 'typeface monospace family'],
    ...rangeEntries('terminal', terminalRanges, 'text history lines spacing'),
    ['Cursor', 'terminal-cursor', 'caret block bar underline'],
    ['Blinking cursor', 'terminal-cursor-blink', 'caret blink'],
  ],
  Models: [
    ['Default model', 'default-model-title', 'new chat thinking effort speed fast'],
    ['Automatic thread titles', 'automatic-titles', 'naming rename'],
    ['Naming model', 'naming-model', 'title branch name'],
    ['Your model picker', 'models-picker', 'add remove reorder favorite list'],
  ],
  Threads: [
    ['Complete inactive threads', 'inactive-threads', 'automatic auto days close clean'],
    ['Complete on merge', 'complete-on-merge', 'automatic auto pull request close'],
    ['Let agents work with other threads', 'thread-collaboration', 'coordination message start'],
    ['Parallel workers', 'worker-limit', 'subagents delegate limit concurrency maximum'],
    ['Archived', 'settings-archived', 'unarchive restore delete archive'],
  ],
  Projects: [['Default folder', 'settings-default-folder', 'directory path clone location']],
  Worktrees: [
    ['New worktree', 'default-new-worktree', 'new chat isolate checkout default'],
    ['Start from remote', 'default-from-remote', 'new chat base branch latest origin fetch'],
    [
      'Automatic cleanup',
      'storage-retention',
      'archived remove delete retention keep days',
      'LiveOnly',
    ],
    ['Snapshot changes', 'storage-snapshots', 'archived save backup', 'LiveOnly'],
    ['Worktrees by project', 'storage-projects', 'size free clean up', 'LiveOnly'],
    ['Event history', 'storage-history', 'log cleanup', 'LiveOnly'],
  ],
  Experimental: [
    ['Show work on a board', 'board-enabled', 'plan workers lanes', 'LiveOnly'],
    ['Suggest decisions', 'observer-enabled', 'memory direction board', 'LiveOnly'],
    ['Observer model', 'observer-model', 'thinking effort decisions', 'LiveOnly'],
  ],
  Server: [
    ['Background service', 'server-service', 'start at login startup install restart', 'LiveOnly'],
  ],
}

const settings = SettingsArea.literals.flatMap((area) => [
  {
    area,
    title: area,
    target: null,
    text: `${area} ${areaTerms[area]}`.toLowerCase(),
    liveOnly: false,
  },
  ...(entries[area] ?? []).map(([title, target, terms = '', access]) => ({
    area,
    title,
    target,
    text: `${title} ${area} ${terms}`.toLowerCase(),
    liveOnly: access === 'LiveOnly',
  })),
])

const distance = (title: string, query: string) => {
  const name = title.toLowerCase()

  if (name === query) {
    return 0
  }

  if (name.startsWith(query)) {
    return 1
  }

  return name.includes(query) ? 2 : 3
}

export const searchSettings = (
  query: string,
  { hidden, preview }: { readonly hidden: ReadonlyArray<SettingsArea>; readonly preview: boolean },
): ReadonlyArray<SettingMatch> => {
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean)

  if (words.length === 0) {
    return []
  }

  const phrase = words.join(' ')

  return settings
    .filter(
      ({ area, text, liveOnly }) =>
        !hidden.includes(area) &&
        !(preview && liveOnly) &&
        words.every((word) => text.includes(word)),
    )
    .toSorted((left, right) => distance(left.title, phrase) - distance(right.title, phrase))
}
