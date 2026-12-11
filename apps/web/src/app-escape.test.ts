import { expect, test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

import { escapeMessage } from './app-escape.ts'
import { initialModel } from './app-state.ts'
import { defaultPreferences } from './settings/preferences.ts'

const id = ThreadId.make('thread-escape-routing')
const runId = RunId.make('run-escape-routing')

const running: ThreadDetail = {
  id,
  project: '/work/harness',
  projectName: 'harness',
  title: 'Escape routing',
  provider: 'Codex',
  status: 'Running',
  runId,
  lastActivityAt: null,
  sequence: 0,
  runStartedAt: null,
  timeline: [],
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
}

const model = initialModel({ ...defaultPreferences, escapeStopsRun: true }, null, {})

const saving = { target: id, name: 'Old', draft: 'New', saving: true, error: null }

test('lets the sidebar search take Escape while a rename is saving', () => {
  expect([
    escapeMessage({ ...model, search: '', threadRename: saving }, running),
    escapeMessage({ ...model, search: '', projectRename: { ...saving, target: '/work' } }, running),
  ]).toEqual([{ _tag: 'PressedEscape' }, { _tag: 'PressedEscape' }])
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
