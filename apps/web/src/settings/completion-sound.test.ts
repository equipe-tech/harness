import { expect, test } from 'bun:test'

import { Effect } from 'effect'

import { CompletionSoundPlayer, playCompletionSound } from './completion-sound.ts'
import type { CompletionSound } from './preferences.ts'

test('silences a pending preview without waiting for the browser to start playback', () => {
  const start = Promise.withResolvers<void>()
  let paused = true

  const player = {
    src: '',
    play: () => {
      paused = false

      return start.promise
    },
    pause: () => {
      paused = true

      start.reject(new DOMException('Playback interrupted', 'AbortError'))
    },
  }

  const select = (sound: CompletionSound) =>
    playCompletionSound(sound).pipe(
      Effect.provideService(CompletionSoundPlayer, player),
      Effect.runSync,
    )

  select('Chime')

  expect(paused).toBe(false)

  select('None')

  expect(paused).toBe(true)
})
