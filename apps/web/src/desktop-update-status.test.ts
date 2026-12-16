import { expect, test } from 'bun:test'

import type { DesktopUpdateState } from '@harness/contracts/desktop-update'

import {
  pendingAfter,
  releaseNoteBlocks,
  updateNotices,
  updatePill,
} from './desktop-update-status.ts'

const idle: DesktopUpdateState = {
  currentVersion: '1.3.0',
  status: 'Idle',
  version: null,
  percent: null,
  releaseNotes: null,
  releaseUrl: null,
  failure: null,
  notApplied: null,
}

const ready: DesktopUpdateState = { ...idle, status: 'Ready', version: '1.4.0' }

const pill = (
  state: DesktopUpdateState,
  pending: 'Check' | 'Install' | 'Restart' | null = null,
) => {
  const shown = updatePill({ state, pending, announced: [] })

  return shown && { label: shown.label, action: shown.action }
}

test('shows the sidebar pill only when an update needs the user', () => {
  expect(pill(idle)).toBeNull()
  expect(pill({ ...idle, status: 'Current' })).toBeNull()
  expect(pill({ ...idle, status: 'Checking' })).toBeNull()

  expect(pill({ ...idle, status: 'Downloading', version: '1.4.0', percent: 41.6 })).toEqual({
    label: 'Updating 42%',
    action: { _tag: 'Open' },
  })

  expect(pill({ ...idle, status: 'Downloading', version: '1.4.0' })?.label).toBe('Updating…')

  expect(pill(ready)).toEqual({
    label: 'Restart to update',
    action: { _tag: 'Install', version: '1.4.0' },
  })

  expect(pill({ ...ready, failure: 'Install' })).toEqual({
    label: 'Retry install',
    action: { _tag: 'Install', version: '1.4.0' },
  })

  expect(pill({ ...idle, status: 'Failed', failure: 'Download' })).toEqual({
    label: 'Retry update',
    action: { _tag: 'Check' },
  })

  expect(pill({ ...idle, status: 'Current', notApplied: '1.4.0' })).toEqual({
    label: 'Update did not install',
    action: { _tag: 'Check' },
  })
})

test('keeps a started action pending until the state push confirms it', () => {
  expect(pill(ready, 'Install')).toEqual({ label: 'Confirming…', action: null })
  expect(pill(ready, 'Restart')).toEqual({ label: 'Restarting…', action: null })

  expect(pill({ ...idle, status: 'Current' }, 'Check')).toEqual({
    label: 'Checking…',
    action: null,
  })

  expect(pendingAfter('Check', { ...idle, status: 'Checking' })).toBe('Check')
  expect(pendingAfter('Check', { ...idle, status: 'Current' })).toBeNull()
  expect(pendingAfter('Install', ready)).toBe('Install')
  expect(pendingAfter('Install', { ...ready, failure: 'Install' })).toBeNull()
  expect(pendingAfter('Restart', { ...ready, failure: 'Install' })).toBeNull()
})

test('announces each ready version once and folds it into a failed install notice', () => {
  const first = updateNotices(ready, [])

  expect(first.notices.map(({ title }) => title)).toEqual(['Harness 1.4.0 is ready'])
  expect(updateNotices({ ...ready, failure: 'Install' }, first.announced).notices).toEqual([])
  expect(updateNotices({ ...ready, version: '1.5.0' }, first.announced).notices).toHaveLength(1)

  const failed = updateNotices({ ...ready, notApplied: '1.4.0' }, [])

  expect(failed.notices.map(({ title }) => title)).toEqual(['Harness 1.4.0 did not install.'])
  expect(updateNotices(ready, failed.announced).notices).toEqual([])

  const newer = updateNotices({ ...ready, version: '1.5.0', notApplied: '1.4.0' }, failed.announced)

  expect(newer.notices.map(({ title }) => title)).toEqual(['Harness 1.5.0 is ready'])
})

test('splits plain release notes into paragraphs and bullet lists', () => {
  expect(
    releaseNoteBlocks('Faster startup.\nFewer restarts.\n\n- Fix sidebar\n- Add updates\nThanks'),
  ).toEqual([
    { kind: 'Paragraph', text: 'Faster startup. Fewer restarts.' },
    { kind: 'List', items: ['Fix sidebar', 'Add updates'] },
    { kind: 'Paragraph', text: 'Thanks' },
  ])
})
