import { afterEach, expect, test } from 'bun:test'

import type { DesktopUpdateState } from '@harness/contracts/desktop-update'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { AppMessage } from './app-state.ts'
import { AppNoDeps, RailWidth } from './App.ts'
import { AnnounceDesktopUpdate, InstallDesktopUpdate } from './desktop-updates.ts'
import { UpdateProgress } from './settings/components/ReleaseNotes.ts'
import { defaultPreferences } from './settings/preferences.ts'
import { UpdatePill } from './workspace/components/UpdatePill.ts'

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

const downloading: DesktopUpdateState = {
  ...idle,
  status: 'Downloading',
  version: '1.4.0',
  percent: 42,
  releaseNotes: '- Faster startup',
  releaseUrl: 'https://github.com/allt-tech/harness/releases/tag/v1.4.0',
}

const ready: DesktopUpdateState = { ...downloading, status: 'Ready', percent: null }

const received = (state: DesktopUpdateState, initial = false) =>
  AppMessage.ReceivedDesktopUpdate({ state, initial })

const workspace = () =>
  HtmlScene.start(AppNoDeps, {
    selected: null,
    initialPreferences: { ...defaultPreferences, inAppNotifications: true },
  })
    .mounted(RailWidth)
    .loaded('workspace', { threads: [], preview: false })
    .keepPending('projects')

afterEach(() => {
  globalThis.harnessDesktop = undefined
})

test('renders no update controls without the desktop bridge', () => {
  const scene = workspace()

  expect(scene.subscriptions).not.toContain('desktop-updates')

  scene
    .click(HtmlLocator.role('button', { name: 'Settings' }))
    .expect(HtmlLocator.role('button', { name: 'Server' }))
    .toExist()
    .expect(HtmlLocator.role('button', { name: 'Updates' }))
    .toBeAbsent()
})

test('keeps the pushed state, installs the requested version, and reverts when cancelled', () => {
  globalThis.harnessDesktop = {
    updates: {
      read: () => Promise.resolve(idle),
      check: () => Promise.resolve(),
      install: () => Promise.resolve('Cancelled'),
      subscribe: () => () => undefined,
    },
  }

  const install = { _tag: 'Requested', action: { _tag: 'Install', version: '1.4.0' } } as const
  const installing = InstallDesktopUpdate.make({ version: '1.4.0' })

  const announced = AnnounceDesktopUpdate.make({
    key: 'update:ready:1.4.0',
    title: 'Harness 1.4.0 is ready',
    type: 'update',
  })

  const scene = workspace()

  expect(scene.subscriptions).toContain('desktop-updates')

  scene
    .subscription('desktop-updates', received(downloading))
    .subscription('desktop-updates', received(idle, true))
    .click(HtmlLocator.role('button', { name: 'Settings' }))
    .click(HtmlLocator.role('button', { name: 'Updates' }))
    .expect(Locator.text('Downloading Harness 1.4.0…'))
    .toExist()
    .mounted(UpdateProgress)
    .subscription('desktop-updates', received(ready))
    .expectExact(announced)
    .expect(HtmlLocator.role('link', { name: 'View release on GitHub' }))
    .toExist()
    .click(HtmlLocator.role('button', { name: 'Restart to update' }))
    .expectExact(announced, installing)
    .expect(HtmlLocator.role('button', { name: 'Confirming…' }))
    .toBeDisabled()
    .resolve(InstallDesktopUpdate, 'Cancelled')
    .click(HtmlLocator.role('button', { name: 'Close Settings' }))
    .childEmit(UpdatePill, install)
    .expectExact(announced, installing)
    .keepPending(installing)
    .childEmit(UpdatePill, install)
    .expectExact(announced, installing)
})

test('shows a restart only after the native confirmation accepts it', () => {
  globalThis.harnessDesktop = {
    updates: {
      read: () => Promise.resolve(ready),
      check: () => Promise.resolve(),
      install: () => Promise.resolve('Installing'),
      subscribe: () => () => undefined,
    },
  }

  workspace()
    .subscription('desktop-updates', received(ready))
    .click(HtmlLocator.role('button', { name: 'Settings' }))
    .click(HtmlLocator.role('button', { name: 'Updates' }))
    .click(HtmlLocator.role('button', { name: 'Restart to update' }))
    .expect(HtmlLocator.role('button', { name: 'Confirming…' }))
    .toBeDisabled()
    .resolve(InstallDesktopUpdate, 'Installing')
    .expect(HtmlLocator.role('button', { name: 'Restarting…' }))
    .toBeDisabled()
})
