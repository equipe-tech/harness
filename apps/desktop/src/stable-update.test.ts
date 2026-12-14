import { expect, test } from 'bun:test'

import { isStableUpgrade, stableUpdates } from './stable-update.ts'

test('only a newer stable release can be downloaded', () => {
  expect(
    ['0.9.9', '1.2.3', '1.2.4', '2.0.0-rc.1', '2.0.0+dev', 'invalid'].filter((version) =>
      isStableUpgrade('1.2.3', version),
    ),
  ).toEqual(['1.2.4'])
})

test('overlapping checks download once and Later needs an explicit restart', async () => {
  const events: Array<string> = []
  const download = Promise.withResolvers<string>()
  let restart = false

  const updates = stableUpdates({
    download: () => {
      events.push('download')

      return download.promise
    },
    confirm: (version) => {
      events.push(version)

      return Promise.resolve(restart)
    },
    install: () => events.push('install'),
    report: (status) => events.push(status),
  })

  const checking = updates.check(false)

  await updates.check(true)

  expect(events).toEqual(['download'])

  download.resolve('1.3.0')

  await checking

  restart = true

  await updates.check(false)

  expect(events).toEqual(['download', '1.3.0'])

  await updates.check(true)

  await updates.check(true)

  expect(events).toEqual(['download', '1.3.0', '1.3.0', 'install'])
})

test('a rejected download can retry but a closed window cannot restart', async () => {
  const events: Array<string> = []
  const choice = Promise.withResolvers<boolean>()
  const dialog = Promise.withResolvers<void>()
  let first = true

  const updates = stableUpdates({
    download: () => {
      if (first) {
        first = false

        return Promise.reject(new Error('offline'))
      }

      return Promise.resolve('2.0.0')
    },
    confirm: () => {
      dialog.resolve()

      return choice.promise
    },
    install: () => events.push('install'),
    report: (status) => events.push(status),
  })

  await updates.check(true)

  const retry = updates.check(true)

  await dialog.promise

  updates.close()

  choice.resolve(true)

  await retry

  expect(events).toEqual(['failed'])
})
