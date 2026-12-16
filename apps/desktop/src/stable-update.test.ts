import { expect, test } from 'bun:test'

import { releaseNotesText } from './release-notes.ts'
import { isStableUpgrade, stableUpdates } from './stable-update.ts'
import { notAppliedVersion } from './update-install-record.ts'

test('only a newer stable release can be downloaded', () => {
  expect(
    ['0.9.9', '1.2.3', '1.2.4', '2.0.0-rc.1', '2.0.0+dev', 'invalid'].filter((version) =>
      isStableUpgrade('1.2.3', version),
    ),
  ).toEqual(['1.2.4'])
})

const offer = { version: '1.3.0', releaseNotes: '- Faster', releaseUrl: 'https://example.test' }

const recorder = (overrides: Partial<Parameters<typeof stableUpdates>[0]> = {}) => {
  const events: Array<string> = []

  const host = {
    find: () => Promise.resolve(offer),
    download: () => Promise.resolve(),
    confirm: (version: string, runs: number | null) => {
      events.push(`confirm ${version} ${runs}`)

      return Promise.resolve(true)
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

test('a background check downloads with progress and waits for an explicit install', async () => {
  const download = Promise.withResolvers<void>()
  const { events, host } = recorder({ download: () => download.promise })
  const updates = stableUpdates(host, '1.2.3', null)

  const checking = updates.check('Automatic')

  await updates.check('Window')

  updates.progress(41.7)

  updates.progress(41.9)

  download.resolve()

  await checking

  await updates.check('Automatic')

  expect(events).toEqual(['Checking', 'Downloading', 'Downloading 41', 'Ready'])

  expect(await updates.install('1.2.9', 2)).toBe('Unavailable')

  expect(await updates.install('1.3.0', 2)).toBe('Installing')

  expect(await updates.install('1.3.0', 2)).toBe('Unavailable')

  expect(events.slice(4)).toEqual(['confirm 1.3.0 2', 'Ready', 'install 1.3.0'])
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

test('a failed install can be retried and a closed window cannot restart', async () => {
  const choice = Promise.withResolvers<boolean>()
  const dialog = Promise.withResolvers<void>()
  let first = true

  const { events, host } = recorder({
    confirm: () => {
      if (first) {
        first = false

        return Promise.resolve(true)
      }

      dialog.resolve()

      return choice.promise
    },
  })

  const updates = stableUpdates(host, '1.2.3', null)

  await updates.check('Menu')

  expect(updates.failed()).toBe(true)

  expect(updates.state()).toMatchObject({ status: 'Ready', failure: 'Install' })

  const retry = updates.install('1.3.0', null)

  await dialog.promise

  updates.close()

  choice.resolve(true)

  expect(await retry).toBe('Cancelled')

  expect(events.filter((event) => event.startsWith('install') || event === 'failed')).toEqual([
    'install 1.3.0',
    'failed',
  ])
})

test('an install record reports only a target the restart did not reach', () => {
  const record = JSON.stringify({ from: '1.2.3', target: '1.3.0' })

  expect([notAppliedVersion(record, '1.2.3'), notAppliedVersion(record, '1.3.0')]).toEqual([
    '1.3.0',
    null,
  ])

  expect(notAppliedVersion('{', '1.2.3')).toBeNull()
})

test('GitHub release HTML becomes plain text notes', () => {
  expect(
    releaseNotesText(
      '<h2>What&#39;s Changed</h2>\n<ul>\n<li>Fix &lt;input&gt; by <a href="x">@a</a></li>\n<li>Add pill</li>\n</ul>',
    ),
  ).toBe("What's Changed\n\n- Fix <input> by @a\n- Add pill")

  expect(releaseNotesText(null)).toBeNull()
})
