import { Effect } from 'effect'
import { BrowserHost } from 'effect/ui/html'

import { schedulesApp, threadId } from './App.schedules.fixture.ts'
import { defaultPreferences } from './settings/preferences.ts'

const root = document.createElement('div')

root.id = 'app'

document.body.append(root)

const { app, sent } = schedulesApp([])

document.addEventListener('list-requests', () => {
  root.dataset.requests = JSON.stringify(sent)
})

Effect.gen(function* () {
  yield* BrowserHost.mountEffect(
    app,
    { selected: threadId, initialPreferences: defaultPreferences },
    root,
  )

  return yield* Effect.never
}).pipe(Effect.scoped, Effect.runFork)
