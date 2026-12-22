import { expect, test } from 'bun:test'
import { dirname, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { AgentDefinitions } from '@harness/agent-loop/worker-role'
import { Effect, FileSystem, Result } from 'effect'

import { agentCatalog } from './agent-catalog.ts'
import { agentDefinitionsLayer } from './agent-definitions.ts'

type Roots = { readonly project: string; readonly home: string }

const scenario = <A, E>(
  files: Readonly<Record<string, string>>,
  use: (roots: Roots) => Effect.Effect<A, E, AgentDefinitions | FileSystem.FileSystem>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-agents-' })
    const roots = { project: join(root, 'project'), home: join(root, 'home') }

    for (const [file, text] of Object.entries(files)) {
      const [scope = '', name = ''] = file.split('/')
      const path = join(root, scope, '.agents', 'agents', name)

      yield* fs.makeDirectory(dirname(path), { recursive: true })

      yield* fs.writeFileString(path, text)
    }

    return yield* use(roots).pipe(Effect.provide(agentDefinitionsLayer(roots.home)))
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

const find =
  (name: string) =>
  ({ project }: Roots) =>
    Effect.flatMap(AgentDefinitions, (definitions) => definitions.find(project, name))

test('reads a file without front matter as the instructions of a writing worker', async () => {
  const found = await scenario(
    { 'home/explorer.md': '# Explore\n\nMap the code.\n' },
    find('explorer'),
  )

  expect(found).toMatchObject({
    value: { instructions: '# Explore\n\nMap the code.', readOnly: false },
  })
})

test('prefers the project file, ignores unknown fields, and treats an inherited model as unset', async () => {
  const found = await scenario(
    {
      'project/reviewer.md':
        '\uFEFF---\ndescription: Reviews\nreadonly: true\nmodel: inherit\nthinking: high\ncolor: red\n---\nProject review.\n',
      'home/reviewer.md': 'Personal review.',
    },
    find('reviewer'),
  )

  expect(found).toMatchObject({
    value: {
      description: 'Reviews',
      instructions: 'Project review.',
      readOnly: true,
      model: undefined,
      thinking: 'high',
    },
  })
})

test.each([
  ['tool list', '---\ntools: Read, Grep\n---\nReview.', 'set readonly: true'],
  ['denied tool list', '---\ndisallowedTools: Bash\n---\nReview.', 'set readonly: true'],
  ['misspelled readonly', '---\nread-only: true\n---\nReview.', 'Write read-only as readonly'],
  ['unclosed front matter', '---\nreadonly: true\nReview.', 'a closing line'],
  ['commented opening line', '--- # agent\nreadonly: true\n---\nReview.', 'an opening'],
  ['repeated readonly', '---\nreadonly: true\nreadonly: false\n---\nReview.', 'more than once'],
  ['invalid YAML', '---\nreadonly: [\n---\nReview.', 'not valid YAML'],
  ['list instead of fields', '---\n- readonly\n---\nReview.', 'key: value fields'],
  ['wrong field type', '---\nreadonly: yes\n---\nReview.', 'readonly'],
  ['empty body', '---\nreadonly: true\n---\n\n', 'no instructions'],
  ['large file', 'x'.repeat(64 * 1024 + 1), 'larger than 64 KiB'],
])('refuses a definition with a %s instead of using the personal one', async (_, text, reason) => {
  const found = await scenario(
    { 'project/reviewer.md': text, 'home/reviewer.md': 'Personal review.' },
    (roots) => Effect.result(find('reviewer')(roots)),
  )

  expect(Result.isFailure(found) ? found.failure.message : found).toContain(reason)
  expect(Result.isFailure(found) ? found.failure.message : found).toContain('project/.agents')
})

test('lists the usable definitions of a new thread with the project file first', async () => {
  const catalog = await scenario(
    {
      'project/reviewer.md': '---\ndescription: Find <bugs>\nreadonly: true\n---\nReview.',
      'project/broken.md': '---\ntools: Read\n---\nReview.',
      'home/broken.md': 'Personal fallback.',
      'home/explorer.md': 'Explore.',
      'home/reviewer.md': '---\ndescription: Personal\n---\nReview.',
      'home/readonly.md': 'Never used.',
      'home/notes.txt': 'Not a definition.',
    },
    ({ project, home }) =>
      Effect.flatMap(FileSystem.FileSystem, (fs) => agentCatalog(fs, project, home)),
  )

  expect(catalog.slice(catalog.indexOf('<available_agents>'))).toBe(
    [
      '<available_agents>',
      '  <agent>',
      '    <name>explorer</name>',
      '  </agent>',
      '  <agent>',
      '    <name>reviewer</name>',
      '    <description>Find &lt;bugs&gt;</description>',
      '    <read_only>true</read_only>',
      '  </agent>',
      '</available_agents>',
    ].join('\n'),
  )
})

test('leaves the block out of a new thread when the definitions cannot be listed', async () => {
  const catalog = await scenario({ 'home/explorer.md': 'Explore.' }, ({ project, home }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      yield* fs.makeDirectory(join(project, '.agents'), { recursive: true })

      yield* fs.writeFileString(join(project, '.agents', 'agents'), 'Not a folder.')

      return yield* agentCatalog(fs, project, home)
    }),
  )

  expect(catalog).toBe('')
})
