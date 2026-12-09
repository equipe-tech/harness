import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { Effect } from 'effect'

import { personalInstructions, projectPrompt } from './project-prompt.ts'

let root = ''

const prompt = (cwd: string, home: string) =>
  Effect.runPromise(
    Effect.flatMap(personalInstructions(home), (personal) => projectPrompt(cwd, personal)).pipe(
      Effect.provide(BunServices.layer),
    ),
  )

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'harness-project-prompt-'))

  await mkdir(join(root, 'home', '.harness'), { recursive: true })

  await mkdir(join(root, 'project', 'packages', 'app'), { recursive: true })

  await mkdir(join(root, 'empty'), { recursive: true })

  await mkdir(join(root, 'broken', '.harness', 'AGENTS.md'), { recursive: true })

  await Bun.spawn(['git', 'init', '--quiet', join(root, 'project')]).exited

  await writeFile(join(root, 'home', '.harness', 'AGENTS.md'), 'Personal rule')

  await writeFile(join(root, 'project', 'AGENTS.md'), 'Root rule')

  await writeFile(join(root, 'project', 'packages', 'app', 'AGENTS.md'), 'App rule')

  await symlink(join(root, 'project', 'packages', 'app'), join(root, 'linked-app'))
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

test('puts the personal instructions before the project instructions', async () => {
  const text = await prompt(join(root, 'project', 'packages', 'app'), join(root, 'home'))

  expect(text.split('\n\n').slice(1)).toEqual([
    '# ~/.harness/AGENTS.md',
    'Personal rule',
    '# AGENTS.md',
    'Root rule',
    '# packages/app/AGENTS.md',
    'App rule',
  ])
})

test('leaves the personal section out when the file is missing', async () => {
  const text = await prompt(join(root, 'project'), join(root, 'empty'))

  expect(text.split('\n\n').slice(1)).toEqual(['# AGENTS.md', 'Root rule'])
})

test('reads each project file once through a symlinked working directory', async () => {
  const text = await prompt(join(root, 'linked-app'), join(root, 'empty'))

  expect(text.split('\n\n').slice(1)).toEqual([
    '# AGENTS.md',
    'Root rule',
    '# packages/app/AGENTS.md',
    'App rule',
  ])
})

test('fails with the personal file when it cannot be read', async () => {
  const failure = await Effect.runPromise(
    personalInstructions(join(root, 'broken')).pipe(Effect.flip, Effect.provide(BunServices.layer)),
  )

  expect(failure).toMatchObject({
    _tag: 'ProjectPromptError',
    file: join(root, 'broken', '.harness', 'AGENTS.md'),
  })
})
