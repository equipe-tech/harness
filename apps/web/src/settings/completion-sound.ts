import { Context, Effect, Layer } from 'effect'
import { constUndefined, constVoid } from 'effect/Function'
import { Command } from 'effect/ui'

import felt from '../../assets/sounds/felt.mp3' with { type: 'file' }
import glass from '../../assets/sounds/glass.mp3' with { type: 'file' }
import pulse from '../../assets/sounds/pulse.mp3' with { type: 'file' }
import signal from '../../assets/sounds/signal.mp3' with { type: 'file' }
import wire from '../../assets/sounds/wire.mp3' with { type: 'file' }
import { CompletionSound } from './preferences.ts'

const recordings = {
  Chime: { label: 'Pulse', src: pulse },
  Ping: { label: 'Signal', src: signal },
  Glass: { label: 'Glass', src: glass },
  Felt: { label: 'Felt', src: felt },
  Wire: { label: 'Wire', src: wire },
}

export const completionSoundOptions = CompletionSound.literals.map((value) => ({
  value,
  label: value === 'None' ? value : recordings[value].label,
}))

type Player = Pick<HTMLAudioElement, 'src' | 'play' | 'pause' | 'removeAttribute' | 'load'>

const CompletionSoundPlayer = Context.Reference<Player | undefined>('web/CompletionSoundPlayer', {
  defaultValue: constUndefined,
})

export const completionSoundLayer = (create: () => Player) =>
  Layer.effect(
    CompletionSoundPlayer,
    Effect.acquireRelease(Effect.sync(create), (player) =>
      Effect.sync(() => {
        player.pause()

        player.removeAttribute('src')

        player.load()
      }),
    ),
  )

export const playCompletionSound = (sound: CompletionSound) =>
  Effect.map(CompletionSoundPlayer, (player) => {
    if (!player) {
      return
    }

    if (sound === 'None') {
      player.pause()

      return
    }

    player.src = recordings[sound].src

    void player.play().catch(constVoid)
  })

export class PlayCompletionSound extends Command.Service<PlayCompletionSound>()(
  'settings/PlayCompletionSound',
  { args: { sound: CompletionSound } },
) {
  static readonly layer = this.toLayer(Effect.succeed(({ sound }) => playCompletionSound(sound)))
}
