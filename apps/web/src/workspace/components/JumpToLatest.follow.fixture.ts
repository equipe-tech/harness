import { Effect } from 'effect'
import { BrowserHost } from 'effect/ui/html'

import { JumpToLatest } from './JumpToLatest.ts'

const sheet = document.createElement('main')
const timeline = document.createElement('div')
const content = document.createElement('div')
const history = document.createElement('div')
const area = document.createElement('section')
const pills = document.createElement('div')

sheet.className = 'sheet'

timeline.className = 'timeline'

timeline.style.cssText = 'height: 200px; overflow-y: auto'

content.className = 'timeline-content'

history.style.height = '2000px'

if (document.body.hasAttribute('data-windowed')) {
  history.dataset['historyWindow'] = ''

  timeline.addEventListener(
    'scroll',
    () => {
      history.style.height = '2400px'
    },
    { once: true },
  )
}

area.className = 'composer-area'

pills.className = 'composer-pills'

content.append(history)

timeline.append(content)

area.append(pills)

sheet.append(timeline, area)

document.body.append(sheet)

Effect.gen(function* () {
  yield* BrowserHost.mountEffect(
    JumpToLatest,
    { progress: { sequence: 1, streamed: 0, notice: null } },
    pills,
  )

  yield* Effect.never
}).pipe(Effect.scoped, Effect.runFork)
