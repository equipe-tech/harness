import { pageAnswerLength } from './visual-page-messages.ts'
import type { PageInput, PageOutput, PageTheme } from './visual-page-messages.ts'

const send = (output: PageOutput) => window.parent.postMessage(output, '*')

let rendered = false

const render = (html: string) => {
  if (rendered) {
    return
  }

  rendered = true

  document.body.append(document.createRange().createContextualFragment(html))

  new ResizeObserver(() =>
    send({ _tag: 'Resized', height: Math.ceil(document.body.getBoundingClientRect().height) }),
  ).observe(document.body)
}

const paint = ({ scheme, variables }: PageTheme) => {
  document.documentElement.dataset['scheme'] = scheme

  for (const [name, value] of Object.entries(variables)) {
    document.documentElement.style.setProperty(name, value)
  }
}

for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
  Reflect.deleteProperty(window, name)
}

Object.defineProperty(window, 'harness', {
  value: Object.freeze({
    answer: (text: unknown) =>
      send({ _tag: 'Answered', text: String(text).slice(0, pageAnswerLength) }),
  }),
})

window.addEventListener('error', ({ error }) => {
  if (error) {
    send({ _tag: 'Failed' })
  }
})

window.addEventListener('unhandledrejection', () => send({ _tag: 'Failed' }))

window.addEventListener('message', ({ source, data }: MessageEvent<PageInput>) => {
  if (source !== window.parent) {
    return
  }

  if (data._tag === 'Theme') {
    paint(data)
  } else {
    render(data.html)
  }
})

send({ _tag: 'Opened' })
