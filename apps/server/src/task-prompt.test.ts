import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { Effect, FileSystem } from 'effect'

import { run } from './scenario.test-utils.ts'
import { isolatedPrompt } from './task-prompt.ts'

const rewritten = Effect.fnUntraced(function* (
  prefix: string,
  linkName: string,
  homeName = 'home',
) {
  const fs = yield* FileSystem.FileSystem

  const directory = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: 'harness-prompt-' }),
  )

  const root = join(directory, 'project')
  const cwd = join(directory, linkName)
  const home = join(directory, homeName)
  const path = join(directory, 'worktree')

  yield* fs.makeDirectory(join(root, prefix), { recursive: true })

  yield* fs.symlink(join(root, prefix), cwd)

  const systemPrompt = ['/etc/hosts', `${home}/.agents/x`, `${cwd}/A`, `${root}/b`].join('\n')
  const prompt = yield* isolatedPrompt({ systemPrompt, cwd }, { root, prefix, path }, home)
  const [before = ''] = prompt.split('\n\n# Isolated worktree')

  return { root, cwd, home, path, lines: before.split('\n') }
})

test.each([
  ['a link that is shorter than the subdirectory', 'x'.repeat(200), 'l'],
  ['a link that is named like the subdirectory', 's', 's'],
])('rewrites only the checkout paths when the project is %s', async (_name, prefix, link) => {
  const { home, path, lines } = await run(rewritten(prefix, link))

  expect(lines).toEqual(['/etc/hosts', `${home}/.agents/x`, `${join(path, prefix)}/A`, `${path}/b`])
})

test('rewrites the logical path of a project that links to the repository root', async () => {
  const { home, path, lines } = await run(rewritten('', 'link'))

  expect(lines).toEqual(['/etc/hosts', `${home}/.agents/x`, `${path}/A`, `${path}/b`])
})

test('rewrites no path of a repository that is the home directory', async () => {
  const { root, cwd, home, lines } = await run(rewritten('', 'link', 'project'))

  expect(lines).toEqual(['/etc/hosts', `${home}/.agents/x`, `${cwd}/A`, `${root}/b`])
})
