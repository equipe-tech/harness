import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { AsyncResult } from 'effect/reactivity'

import { threadDetail } from './app-scene.test-utils.ts'
import { initialModel } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { previewTarget } from './app-thread-preview.ts'
import { defaultPreferences } from './settings/preferences.ts'
import { Trigger } from './workspace/composer-trigger.ts'
import { blankDraft } from './workspace/thread-draft.ts'

const open = {
  id: ThreadId.make('open'),
  title: 'Open thread',
  project: '/work',
  projectName: 'Work',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
} as const

const other = { ...open, id: ThreadId.make('other'), title: 'Other thread' }
const last = { ...open, id: ThreadId.make('last'), title: 'Last thread' }

const queries = {
  workspace: AsyncResult.success({ threads: [open, other, last], preview: false }),
  thread: AsyncResult.success(threadDetail(open)),
}

const previewed = (hoveredThread: ThreadId, change: Partial<AppModel> = {}) =>
  previewTarget(queries, {
    ...initialModel(defaultPreferences, null, {}),
    selected: open.id,
    hoveredThread,
    ...change,
  })?.thread.title

test('previews the hovered thread but not the open one, nor over an overlay or an open menu', () => {
  expect(previewed(other.id)).toBe('Other thread')
  expect(previewed(open.id)).toBeUndefined()
  expect(previewed(open.id, { inboxOpen: true })).toBe('Open thread')
  expect(previewed(other.id, { overlaidSidebar: true })).toBeUndefined()

  expect(
    previewed(other.id, {
      threadMenu: { id: other.id, context: false, opening: 1, location: null },
    }),
  ).toBeUndefined()
})

test('opens no second speculative read while an archive command prepares the next thread', () => {
  const trigger = Trigger.Open({ character: '/', start: 0, query: 'a', active: null })
  const archiving = { drafts: { [open.id]: { ...blankDraft, trigger } } }

  expect(previewed(last.id)).toBe('Last thread')
  expect(previewed(other.id, archiving)).toBe('Other thread')
  expect(previewed(last.id, archiving)).toBeUndefined()
})

test('names the hovered thread by a rename that the server has not confirmed', () => {
  const rename = {
    id: other.id,
    sequence: 1,
    edit: { _tag: 'Rename', previous: other.title, title: 'Renamed thread' },
    sending: true,
    overlay: true,
  } as const

  expect(previewed(other.id, { threadChanges: [rename] })).toBe('Renamed thread')
})
