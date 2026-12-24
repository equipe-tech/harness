import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { Effect, FileSystem } from 'effect'

import { fixture } from './completion-policy.fixture.ts'
import { git } from './git-checkout.ts'
import { commit, push, repository, scenario } from './pull-request.fixture.ts'
import { runShell } from './scenario.test-utils.ts'

const cases = [
  { title: 'in the repository', key: 'format.clean', nested: false, completed: 1 },
  { title: 'only in a submodule', key: 'format.process', nested: true, completed: 1 },
  { title: 'under a name Git cannot override', key: 'a=b.clean', nested: false, completed: 0 },
]

test.each(cases)('never runs a Git filter configured $title', ({ key, nested, completed }) =>
  scenario(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { project, finished, open } = yield* fixture
      const id = yield* finished()
      const owner = nested ? yield* repository(join(project, 'vendor')) : project
      const file = join(owner, 'notes')
      const marker = join(project, '..', 'filter-ran')

      yield* fs.writeFileString(file, 'text')

      yield* fs.writeFileString(
        join(owner, '.gitattributes'),
        `notes filter=${key.slice(0, key.lastIndexOf('.'))}\n`,
      )

      yield* git(owner, ['add', '.'])

      yield* commit(owner, 'filtered')

      if (nested) {
        yield* git(project, ['add', 'vendor'])

        yield* commit(project, 'vendor')
      }

      yield* push(project, 'main')

      const command = `touch '${marker}'; cat`

      yield* git(owner, ['config', `filter.${key}`, command])

      yield* fs.utimes(file, 1, 1)

      const { policies } = yield* open(id)

      const draft = {
        ...(yield* policies.get(null)),
        policy: { inactivityDays: 1, merged: false, suggestClosed: false },
      }

      yield* policies.preview(draft)

      yield* policies.set(draft)

      expect(yield* policies.sweep()).toHaveLength(completed)
      expect(yield* fs.exists(marker)).toBe(false)

      yield* runShell('git --no-optional-locks status --porcelain', project)

      expect(yield* fs.exists(marker)).toBe(true)
    }),
  ),
)
