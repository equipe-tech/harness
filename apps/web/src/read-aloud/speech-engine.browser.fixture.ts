import { browserSpeech } from './speech-engine.ts'

const voices = [
  { voiceURI: 'cloud', name: 'Cloud', lang: 'en-US', localService: false, default: true },
  { voiceURI: 'samantha', name: 'Samantha', lang: 'en-US', localService: true, default: false },
]

const calls: Array<string> = []

class Utterance extends EventTarget {
  readonly text: string
  voice = voices[0]
  lang = ''
  rate = 1

  constructor(text: string) {
    super()

    this.text = text
  }
}

const synthesis = Object.assign(new EventTarget(), {
  speaking: false,
  pending: false,
  getVoices: () => voices,
  speak: ({ text, voice, rate }: Utterance) => {
    calls.push(`speak ${voice?.voiceURI} ${rate} ${text}`)
  },
  cancel: () => calls.push('cancel'),
  pause: () => calls.push('pause'),
  resume: () => calls.push('resume'),
})

Object.defineProperty(window, 'speechSynthesis', { value: synthesis })

Object.defineProperty(window, 'SpeechSynthesisUtterance', { value: Utterance })

const engine = browserSpeech(window)

const events = {
  started: () => {},
  word: () => {},
  done: () => {},
  failed: () => calls.push('failed'),
}

engine?.speak({ text: 'Hello.', voice: 'samantha', speed: 1.5 }, events)

engine?.speak({ text: 'Secret.', voice: 'cloud', speed: 1 }, events)

window.dispatchEvent(new Event('pagehide'))

document.body.dataset['calls'] = calls.join('|')
