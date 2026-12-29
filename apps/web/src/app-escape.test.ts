import { expect, test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'

import { escapeMessage } from './app-escape.ts'
import { threadDetail } from './app-scene.test-utils.ts'
import { initialModel } from './app-state.ts'
import { defaultPreferences } from './settings/preferences.ts'

const id = ThreadId.make('thread-escape-routing')
const runId = RunId.make('run-escape-routing')

const running = {
  ...threadDetail({
    id,
    project: '/work/harness',
    projectName: 'harness',
    title: 'Escape routing',
    provider: 'Codex',
    status: 'Running',
    lastActivityAt: null,
  }),
  runId,
}

const model = initialModel({ ...defaultPreferences, escapeStopsRun: true }, null, {})

test('gives Escape to the menu before selection and to selection before stopping a run', () => {
  const picking = {
    ...model,
    selection: {
      project: '/work/harness',
      expectedMemberships: [{ thread: id, group: null }],
      anchor: id,
    },
  }

  expect(
    escapeMessage(
      { ...picking, threadMenu: { id, context: false, location: null, opening: 1 } },
      running,
    ),
  ).toBeUndefined()

  expect(escapeMessage(picking, running)).toEqual({ _tag: 'PressedEscape' })
})

test('gives Escape to an open sidebar only while it is the narrow-screen overlay', () => {
  expect([
    escapeMessage({ ...model, panelOpen: true, overlaidSidebar: true }, running),
    escapeMessage({ ...model, panelOpen: true, overlaidSidebar: false }, running),
    escapeMessage({ ...model, search: '', overlaidSidebar: false }, running),
  ]).toEqual([
    { _tag: 'PressedEscape' },
    { _tag: 'RequestedStop', id, runId },
    { _tag: 'PressedEscape' },
  ])
})
