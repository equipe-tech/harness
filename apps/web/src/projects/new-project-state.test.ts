import { expect, test } from 'bun:test'

import { GitHubStatus } from '@harness/contracts/github-connection'
import { AsyncResult } from 'effect/reactivity'

import { creationJob, initialNewProject } from './new-project-state.ts'
import type { NewProjectQueries } from './new-project-state.ts'

const queries = (organizations: ReadonlyArray<string>): NewProjectQueries => ({
  github: AsyncResult.success(GitHubStatus.cases.SignedIn.make({ login: 'ana', ready: true })),
  defaults: AsyncResult.success({ host: 'studio', folder: '~/Workspaces' }),
  organizations: AsyncResult.success(organizations),
  target: AsyncResult.success({ shown: '~/Workspaces/ledger', exists: false }),
})

test('creates for a chosen owner only while the current account still lists it', () => {
  const model = { ...initialNewProject, name: 'ledger', owner: 'equipe-tech' }

  expect([
    creationJob(model, queries(['equipe-tech']))?.github?.owner,
    creationJob(model, queries(['serra'])),
  ]).toEqual(['equipe-tech', undefined])
})
