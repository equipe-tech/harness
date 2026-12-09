import { expect, test } from 'bun:test'

import type { NewChat } from '@harness/contracts/workspace-rpc'

import { chosenProject } from './new-chat-state.ts'

const data: NewChat = {
  quotas: {},
  host: 'studio',
  projects: [
    { name: 'harness', path: '/work/harness' },
    { name: 'atlas', path: '/work/atlas' },
  ],
  models: [],
  accounts: [],
  model: 'sol',
  thinking: 'medium',
  speed: 'standard',
}

test('keeps the picked project until the app opens the chat in another project', () => {
  const picked = { project: '/work/atlas', pickedFor: null, added: [] }

  const opened = {
    ...picked,
    added: [{ name: 'ledger', path: '/work/ledger' }],
  }

  expect(chosenProject(data, picked, null)).toBe('/work/atlas')

  expect(chosenProject(data, opened, '/work/ledger')).toBe('/work/ledger')

  expect(chosenProject(data, { ...picked, pickedFor: '/work/harness' }, '/work/harness')).toBe(
    '/work/atlas',
  )
})
