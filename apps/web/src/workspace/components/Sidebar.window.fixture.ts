import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { AsyncResult } from 'effect/reactivity'
import { BrowserHost, Html } from 'effect/ui/html'

import { navigation } from '../../app-navigation.ts'
import { AppMessage, AppModel, initialModel } from '../../app-state.ts'
import { defaultPreferences } from '../../settings/preferences.ts'

const projects = document.body.hasAttribute('data-projects')
const inbox = document.body.hasAttribute('data-inbox')
const lifecycle = document.body.hasAttribute('data-lifecycle')

const filed = (index: number): Partial<ThreadSummary> => {
  const at = 1_800_000_000_000 + index * 86_400_000
  const revision = String(index)

  if (index < 120) {
    return { status: 'Done', lifecycle: { state: 'Completed', at, revision, reason: 'Inactivity' } }
  }

  return {
    status: index === 120 ? 'Running' : 'Done',
    lifecycle: { state: 'Snoozed', at, revision, ...(index !== 239 && { until: at + 60_000 }) },
  }
}

const threads = Array.from({ length: 360 }, (_, index): ThreadSummary => ({
  id: ThreadId.make(`entry-${index}`),
  title: `Task ${index}`,
  project: projects ? `/project/${index}` : '/work',
  projectName: projects ? `Project ${index}` : 'Work',
  provider: 'Codex',
  status: inbox ? 'Done' : 'Idle',
  lastActivityAt: inbox ? index : null,
  ...(lifecycle && filed(index)),
  ...(index >= 240 && { archivedAt: index }),
}))

const queries = {
  workspace: AsyncResult.success({ threads, preview: projects }),
  thread: AsyncResult.initial(),
  projects: AsyncResult.initial(),
}

const Fixture = Html.component({
  name: 'SidebarFixture',
  model: AppModel,
  message: AppMessage,
}).make({
  init: () => ({
    ...initialModel(defaultPreferences, null, {}),
    selected: ThreadId.make('entry-120'),
    panelOpen: true,
  }),
  update: ($, message) => {
    switch (message._tag) {
      case 'ToggledSearch':
        return $.evolve({ search: '' })
      case 'ChangedSearch':
        return $.evolve({ search: message.text })
      case 'SwitchedView':
        return $.evolve({ view: message.view, search: null })
      case 'ToggledProject':
        return $.evolve({ collapsed: (current) => (current.length === 0 ? [message.project] : []) })
      case 'PickedThread':
        return $.evolve({ selected: message.id })
      case 'ChangedThreadMenu':
        return $.evolve({
          threadMenu: message.open ? { id: message.id, opening: 1, location: null } : null,
        })
      default:
        return $.model
    }
  },
  view: (h, model) => h.div.class('shell').children(navigation(h, queries, model)),
})

Effect.gen(function* () {
  yield* BrowserHost.mountEffect(Fixture, {}, document.body)

  yield* Effect.never
}).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer), Effect.runFork)
