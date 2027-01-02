import type { ThreadId } from '@harness/contracts/ids'

import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import type { ReadAloudPreferences } from './read-aloud/read-aloud-preferences.ts'
import type { Preferences } from './settings/preferences.ts'
import { shownSideChat, shownWorker } from './workspace/worker-panel.ts'

export const pickedReadingSpeed = (
  preferences: Preferences,
  speed: ReadAloudPreferences['speed'],
) =>
  AppMessage.ChangedPreferences({
    preferences: { ...preferences, readAloud: { ...preferences.readAloud, speed } },
  })

export const audibleThreads = (
  { composing, settings, workerPanel }: AppModel,
  selected: ThreadId | undefined,
): ReadonlyArray<ThreadId | null> => {
  if (settings !== null) {
    return settings === 'Chat' ? [null] : []
  }

  const main = composing ? undefined : selected

  return [main, shownSideChat(workerPanel)?.id, shownWorker(workerPanel)].filter(
    (thread) => thread !== undefined && thread !== null,
  )
}
