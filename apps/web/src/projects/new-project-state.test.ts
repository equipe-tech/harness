import { expect, test } from 'bun:test'

import { GitHubStatus } from '@harness/contracts/github-connection'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import { creationJob, initialNewProject, nameProblem } from './new-project-state.ts'
import type { NewProjectQueries } from './new-project-state.ts'

const listed = (result: NewProjectQueries['organizations'][number]['result']) => [
  { args: { login: 'ana' }, result, patched: false },
]

const queries = (organizations: ReadonlyArray<string>): NewProjectQueries => ({
  github: AsyncResult.success(GitHubStatus.cases.SignedIn.make({ login: 'ana', ready: true })),
  defaults: AsyncResult.success({ host: 'studio', folder: '~/Workspaces' }),
  organizations: listed(AsyncResult.success(organizations)),
  target: AsyncResult.success({ shown: '~/Workspaces/ledger', exists: false }),
})

test('names the length limit only for a project name over 100 characters', () => {
  expect(nameProblem('a'.repeat(100))).toBeUndefined()

  expect(nameProblem('a'.repeat(101))).toBe(
    'This name is longer than 100 characters. Choose a shorter name.',
  )

  expect(nameProblem('two words')).toBe('Use letters, numbers, dots, dashes, or underscores.')
})

test('creates for a chosen owner only while the current account still lists it', () => {
  const model = { ...initialNewProject, name: 'ledger', owner: 'equipe-tech' }

  expect([
    creationJob(model, queries(['equipe-tech']))?.github?.owner,
    creationJob(model, queries(['serra'])),
  ]).toEqual(['equipe-tech', undefined])
})

test('keeps an explicit repository choice through a status or organization refresh', () => {
  const model = { ...initialNewProject, name: 'ledger', github: true, owner: 'equipe-tech' }
  const loaded = queries(['equipe-tech'])
  const signedOut = AsyncResult.success(GitHubStatus.cases.SignedOut.make({}))
  const checking = listed(AsyncResult.success(['equipe-tech'], { waiting: true }))
  const failed = AsyncResult.fail(new WorkspaceError({ reason: 'Unavailable' }))

  expect(creationJob(model, { ...loaded, github: signedOut })).toBeUndefined()
  expect(creationJob(model, { ...loaded, organizations: checking })).toBeUndefined()
  expect(creationJob(model, { ...loaded, github: failed })).toBeUndefined()
  expect(creationJob({ ...model, github: false }, { ...loaded, github: failed })?.github).toBeNull()
})

test('never creates a personal repository with an unverified account', () => {
  const model = { ...initialNewProject, name: 'ledger' }
  const loaded = queries([])
  const failed = listed(AsyncResult.fail(new WorkspaceError({ reason: 'InvalidAccount' })))

  const checking = AsyncResult.success(
    GitHubStatus.cases.SignedIn.make({ login: 'ana', ready: true }),
    { waiting: true },
  )

  const switched = AsyncResult.success(
    GitHubStatus.cases.SignedIn.make({ login: 'ben', ready: true }),
  )

  expect(creationJob(model, { ...loaded, github: switched })).toBeUndefined()
  expect(creationJob(model, { ...loaded, github: checking })).toBeUndefined()
  expect(creationJob(model, { ...loaded, organizations: failed })).toBeUndefined()

  expect(
    creationJob({ ...model, github: false }, { ...loaded, organizations: failed })?.github,
  ).toBeNull()
})

test('keeps a verified personal target when organizations are not requested or unavailable', () => {
  const model = { ...initialNewProject, name: 'ledger' }
  const loaded = queries([])
  const failed = listed(AsyncResult.fail(new WorkspaceError({ reason: 'Unavailable' })))

  const refreshing = listed(AsyncResult.success(['private-team'], { waiting: true }))

  for (const organizations of [[], listed(AsyncResult.initial(true)), refreshing, failed]) {
    expect(creationJob(model, { ...loaded, organizations })?.github).toEqual({
      login: 'ana',
      owner: 'ana',
      visibility: 'Private',
    })
  }
})
