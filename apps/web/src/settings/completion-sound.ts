import { Context, Effect } from 'effect'
import { constVoid } from 'effect/Function'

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

type Player = Pick<HTMLAudioElement, 'src' | 'play' | 'pause'>

export const CompletionSoundPlayer = Context.Reference<Player | undefined>(
  'web/CompletionSoundPlayer',
  { defaultValue: () => (typeof Audio === 'undefined' ? undefined : new Audio()) },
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
