import { expect, test } from 'bun:test'

import type { NewChat } from '@harness/contracts/workspace-rpc'

import { checkoutChoice } from './new-chat-checkout.ts'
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

test('does not retarget a restored draft when its project is no longer listed', () => {
  const draft = { project: '/work/removed', pickedFor: '/work/atlas', added: [] }

  expect(chosenProject(data, draft, '/work/atlas')).toBeUndefined()
})

test('a missing project from a sidebar handoff never falls back to the first project', () => {
  const opened = { project: null, pickedFor: '/work/removed', added: [] }

  expect(chosenProject(data, opened, '/work/removed')).toBeUndefined()
})

test('starts in the current checkout of a repository without commits', () => {
  const model = {
    base: null,
    newWorktree: null,
    fromRemote: null,
    worktree: null,
    existingBranch: null,
  }

  const defaults = { newWorktree: true, fromRemote: false }

  const unborn = { project: '/work/ledger', current: 'main', branches: [], worktrees: [] }

  const committed = { ...unborn, branches: ['main'] }

  expect([
    checkoutChoice(unborn, model, defaults),
    checkoutChoice(committed, model, defaults),
  ]).toEqual([{ _tag: 'Current' }, { _tag: 'NewWorktree', base: 'main' }])
})
