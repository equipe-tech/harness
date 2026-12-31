import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { releaseNotesText } from './release-notes.ts'
import { isStableUpgrade, stableUpdates } from './stable-update.ts'
import { installRecord, notAppliedVersion } from './update-install-record.ts'

test('only a newer stable release can be downloaded', () => {
  expect(
    ['0.9.9', '1.2.3', '1.2.4', '2.0.0-rc.1', '2.0.0+dev', 'invalid'].filter((version) =>
      isStableUpgrade('1.2.3', version),
    ),
  ).toEqual(['1.2.4'])
})

const offer = { version: '1.3.0', releaseNotes: '- Faster', releaseUrl: 'https://example.test' }

const recorder = (
  overrides: Partial<Parameters<typeof stableUpdates>[0]> = {},
  answer = () => Promise.resolve(true),
) => {
  const events: Array<string> = []
  const workspace = { owned: true }

  const host = {
    workspace: () => workspace,
    find: () => Promise.resolve(offer),
    download: () => Promise.resolve(),
    confirm: (version: string, runs: number | null) => {
      events.push(`confirm ${version} ${runs}`)

      return answer()
    },
    install: (version: string) => events.push(`install ${version}`),
    report: (status: string) => events.push(status),
    publish: ({
      status,
      percent,
      failure,
    }: {
      status: string
      percent: number | null
      failure: string | null
    }) =>
      events.push(
        `${status}${percent === null ? '' : ` ${percent}`}${failure ? ` ${failure}` : ''}`,
      ),
    ...overrides,
  }

  return { events, host }
}

test('a background download reports progress and a joined menu check offers it once', async () => {
  const started = Promise.withResolvers<void>()
  const download = Promise.withResolvers<void>()

  const { events, host } = recorder({
    download: () => {
      started.resolve()

      return download.promise
    },
  })

  const updates = stableUpdates(host, '1.2.3', null)

  const checking = updates.check('Automatic')
  const menu = updates.check('Menu')
  const window = updates.check('Window')

  await started.promise

  updates.progress(41.7)

  updates.progress(41.9)

  download.resolve()

  await Promise.all([checking, menu, window])

  expect(events).toEqual([
    'Checking',
    'Downloading',
    'Downloading 41',
    'Ready',
    'confirm 1.3.0 null',
    'Ready',
    'install 1.3.0',
  ])
})

test('Later keeps the download ready and a second request can install it', async () => {
  let accept = false

  const { events, host } = recorder({}, () => Promise.resolve(accept))

  const updates = stableUpdates(host, '1.2.3', null)

  await updates.check('Automatic')

  expect(await updates.install('1.2.9', 2)).toBe('Unavailable')

  expect(await updates.install('1.3.0', 2)).toBe('Cancelled')

  expect(updates.state()).toMatchObject({ status: 'Ready', version: '1.3.0', failure: null })

  await updates.check('Automatic')

  accept = true

  expect(await updates.install('1.3.0', 0)).toBe('Installing')

  expect(events.slice(3)).toEqual(['confirm 1.3.0 2', 'confirm 1.3.0 0', 'Ready', 'install 1.3.0'])
})

test('a replacement workspace with the same ownership requires fresh restart consent', async () => {
  let active = { owned: true }
  let choice = Promise.withResolvers<boolean>()

  const { events, host } = recorder({ workspace: () => active }, () => choice.promise)

  const updates = stableUpdates(host, '1.2.3', null)

  await updates.check('Automatic')

  const first = updates.install('1.3.0', 1)

  active = { owned: true }

  choice.resolve(true)

  expect(await first).toBe('Cancelled')

  expect(updates.state().status).toBe('Ready')

  choice = Promise.withResolvers<boolean>()

  const retry = updates.install('1.3.0', 2)

  expect(events.slice(3)).toEqual(['confirm 1.3.0 1', 'confirm 1.3.0 2'])

  choice.resolve(true)

  expect(await retry).toBe('Installing')

  expect(events.slice(5)).toEqual(['Ready', 'install 1.3.0'])
})

test('a second install request does not open another confirmation', async () => {
  const choice = Promise.withResolvers<boolean>()

  const { events, host } = recorder({}, () => choice.promise)

  const updates = stableUpdates(host, '1.2.3', null)

  await updates.check('Automatic')

  const first = updates.install('1.3.0', 1)

  expect(await updates.install('1.3.0', 1)).toBe('Unavailable')

  choice.resolve(true)

  expect(await first).toBe('Installing')

  expect(events.filter((event) => !/^[A-Z]/.test(event))).toEqual([
    'confirm 1.3.0 1',
    'install 1.3.0',
  ])
})

test('a rejected download can be retried until the same version is ready', async () => {
  let reject = true

  const { host } = recorder({
    download: () => (reject ? Promise.reject(new Error('offline')) : Promise.resolve()),
  })

  const updates = stableUpdates(host, '1.2.3', null)

  await updates.check('Automatic')

  expect(updates.state()).toMatchObject({ status: 'Failed', failure: 'Download', version: '1.3.0' })

  reject = false

  await updates.check('Window')

  expect(updates.state()).toMatchObject({ status: 'Ready', failure: null, version: '1.3.0' })
})

test('a failed background check keeps the last state while a window check reports it', async () => {
  const { events, host } = recorder({ find: () => Promise.reject(new Error('offline')) })
  const updates = stableUpdates(host, '1.2.3', '1.3.0')

  await updates.check('Automatic')

  await updates.check('Window')

  await updates.check('Menu')

  expect(events).toEqual([
    'Checking',
    'Idle',
    'Checking',
    'Failed Check',
    'Checking',
    'Failed Check',
    'failed',
  ])

  expect(updates.state().notApplied).toBe('1.3.0')
})

test('a failed install handoff is reported and can be retried until the window closes', async () => {
  const choice = Promise.withResolvers<boolean>()
  const dialog = Promise.withResolvers<void>()
  let confirmations = 0
  let handoff = false

  const { events, host } = recorder({
    confirm: () => {
      confirmations += 1

      if (confirmations < 3) {
        return Promise.resolve(true)
      }

      dialog.resolve()

      return choice.promise
    },
    install: (version) => {
      if (!handoff) {
        throw new Error('read-only profile')
      }

      events.push(`install ${version}`)
    },
  })

  const updates = stableUpdates(host, '1.2.3', null)

  await updates.check('Automatic')

  expect(await updates.install('1.3.0', null)).toBe('Failed')

  expect(updates.state()).toMatchObject({ status: 'Ready', failure: 'Install' })

  handoff = true

  expect(await updates.install('1.3.0', null)).toBe('Installing')

  expect(updates.installing()).toBe(true)
  expect(updates.failed()).toBe(true)
  expect(updates.installing()).toBe(false)

  const retry = updates.install('1.3.0', null)

  await dialog.promise

  updates.close()

  choice.resolve(true)

  expect(await retry).toBe('Cancelled')

  expect(events.filter((event) => event.startsWith('install') || event === 'failed')).toEqual([
    'failed',
    'install 1.3.0',
    'failed',
  ])
})

test('an install record reports a target the restart did not reach once', () => {
  const profile = mkdtempSync(join(tmpdir(), 'desktop-update-'))

  try {
    installRecord(profile, '1.2.3').record('1.3.0')

    const relaunch = () => installRecord(profile, '1.2.3').takeNotApplied()

    expect([relaunch(), relaunch()]).toEqual(['1.3.0', null])

    installRecord(profile, '1.2.3').record('1.3.0')

    expect(installRecord(profile, '1.3.0').takeNotApplied()).toBeNull()

    mkdirSync(join(profile, 'update-install.json'))

    expect(relaunch()).toBeNull()

    expect(notAppliedVersion('{', '1.2.3')).toBeNull()
  } finally {
    rmSync(profile, { recursive: true, force: true })
  }
})

test('GitHub release HTML becomes plain text notes', () => {
  expect(
    releaseNotesText(
      '<h2>What&#39;s Changed</h2>\n<ul>\n<li>Fix &lt;input&gt; by <a href="x">@a</a></li>\n<li>Add pill</li>\n</ul>',
    ),
  ).toBe("What's Changed\n\n- Fix <input> by @a\n- Add pill")

  expect(releaseNotesText(null)).toBeNull()
})

test('release notes keep the space between inline elements and drop it around blocks', () => {
  expect(
    releaseNotesText(
      '<p>Rename <code>foo</code> <code>bar</code>\n<b>now</b></p>\n<ul>\n<li><a href="x">One</a>\n</li>\n<li>\n<b>Two</b></li>\n</ul>',
    ),
  ).toBe('Rename foo bar now\n\n- One\n- Two')
})
