import { expect, test } from 'bun:test'

import { Effect } from 'effect'

import { completionSoundLayer, playCompletionSound } from './completion-sound.ts'

const pendingPlayer = () => {
  const start = Promise.withResolvers<void>()

  return {
    src: '',
    paused: true,
    loaded: '',
    play() {
      this.paused = false
      this.loaded = this.src

      return start.promise
    },
    pause() {
      this.paused = true

      start.reject(new DOMException('Playback interrupted', 'AbortError'))
    },
    removeAttribute(name: string) {
      if (name === 'src') {
        this.src = ''
      }
    },
    load() {
      this.loaded = this.src
    },
  }
}

test('silences a pending preview without waiting for the browser to start playback', () => {
  const player = pendingPlayer()

  Effect.gen(function* () {
    yield* playCompletionSound('Chime')

    expect(player.paused).toBe(false)

    yield* playCompletionSound('None')

    expect(player.paused).toBe(true)
  }).pipe(Effect.provide(completionSoundLayer(() => player)), Effect.runSync)
})

test('releases pending audio when the mounted app shuts down', () => {
  const player = pendingPlayer()

  Effect.gen(function* () {
    yield* playCompletionSound('Wire')

    expect(player.loaded).not.toBe('')
    expect(player.paused).toBe(false)
  }).pipe(Effect.provide(completionSoundLayer(() => player)), Effect.runSync)

  expect(player.paused).toBe(true)
  expect(player.loaded).toBe('')
})
