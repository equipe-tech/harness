import { expect, test } from 'bun:test'

import { workspaceReplacement } from './workspace-replacement.ts'

const workspace = () => {
  const events = new Array<string>()
  const flush = Promise.withResolvers<boolean>()
  let enabled = true
  let quitting = false

  const replace = workspaceReplacement(
    {
      isEnabled: () => enabled,
      isDestroyed: () => false,
      setEnabled: (value) => {
        enabled = value

        events.push(value ? 'editable' : 'disabled')
      },
    },
    () => {
      events.push('flush')

      return flush.promise
    },
    () => !quitting,
  )

  return {
    events,
    flush,
    replace,
    quit: () => {
      quitting = true
    },
  }
}

test('a replacement disables input before saving and through navigation', async () => {
  const { events, flush, replace } = workspace()
  const loaded = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()

  const change = replace(async () => {
    events.push('bind')

    entered.resolve()

    await loaded.promise

    events.push('loaded')
  })

  expect(events).toEqual(['disabled', 'flush'])

  flush.resolve(true)

  await entered.promise

  expect(events).toEqual(['disabled', 'flush', 'bind'])

  loaded.resolve()

  await change

  expect(events).toEqual(['disabled', 'flush', 'bind', 'loaded', 'editable'])
})

const failedLoad = () => Promise.reject(new Error('Cannot load'))

test('a failed navigation restores input and a quit during flush cancels replacement', async () => {
  const { events, flush, replace, quit } = workspace()

  flush.resolve(true)

  await expect(replace(failedLoad)).rejects.toThrow('Cannot load')

  const change = replace(failedLoad)

  quit()

  await change

  expect(events).toEqual(['disabled', 'flush', 'editable', 'disabled', 'flush', 'editable'])
})
