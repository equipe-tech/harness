import { expect, test } from 'bun:test'
import { dirname, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { AgentDefinitions } from '@harness/agent-loop/worker-role'
import { ByteSize, Effect, FileSystem, Result, Stream } from 'effect'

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
      '    <name>reviewer</name>',
      '    <description>Find &lt;bugs&gt;</description>',
      '    <read_only>true</read_only>',
      '  </agent>',
      '  <agent>',
      '    <name>explorer</name>',
      '  </agent>',
      '</available_agents>',
    ].join('\n'),
  )
})

const listedNames = (catalog: string) =>
  Array.from(catalog.matchAll(/<name>([^<]*)<\/name>/gu), ([, name]) => name)

const personalFiles = (count: number, text: string) =>
  Object.fromEntries(
    Array.from({ length: count }, (_, index) => [
      `home/a${String(index).padStart(3, '0')}.md`,
      text,
    ]),
  )

test('gives project definitions the prompt budget before personal ones', async () => {
  const catalog = await scenario(
    {
      ...personalFiles(40, `---\ndescription: ${'d'.repeat(1024)}\n---\nHelp.`),
      'project/zeta.md': 'Check.',
      'project/reviewer.md': 'Review.',
    },
    ({ project, home }) =>
      Effect.flatMap(FileSystem.FileSystem, (fs) => agentCatalog(fs, project, home)),
  )

  expect(listedNames(catalog).slice(0, 3)).toEqual(['reviewer', 'zeta', 'a000'])
  expect(listedNames(catalog).length).toBeLessThan(42)
})

test('reads at most 100 definition files for a new thread, project files first', async () => {
  const opened: Array<string> = []

  const catalog = await scenario(
    { ...personalFiles(105, 'Help.'), 'project/zeta.md': 'Check.' },
    ({ project, home }) =>
      Effect.flatMap(FileSystem.FileSystem, (fs) =>
        agentCatalog(
          {
            ...fs,
            readDirectory: (path) =>
              Effect.map(fs.readDirectory(path), (entries) => entries.toSorted().toReversed()),
            stream: (path, options) => {
              opened.push(path)

              return fs.stream(path, options)
            },
          },
          project,
          home,
        ),
      ),
  )

  expect(opened).toHaveLength(100)
  expect(listedNames(catalog)).toHaveLength(100)
  expect(listedNames(catalog)[0]).toBe('zeta')
  expect(listedNames(catalog).at(-1)).toBe('a098')
  expect(catalog).toEndWith('</available_agents>\n6 more agent definitions are not listed.')
})

test('stops reading one byte past the limit when a file grew after it was checked', async () => {
  let delivered = 0

  const found = await scenario(
    { 'project/reviewer.md': 'x'.repeat(256 * 1024) },
    ({ project, home }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem

        const grown: FileSystem.FileSystem = {
          ...fs,
          stat: (path) =>
            Effect.map(fs.stat(path), (info) => ({ ...info, size: ByteSize.bytes(1) })),
          stream: (path, options) =>
            fs.stream(path, options).pipe(
              Stream.tap((chunk) =>
                Effect.sync(() => {
                  delivered += chunk.length
                }),
              ),
            ),
        }

        return yield* Effect.flatMap(AgentDefinitions, (definitions) =>
          definitions.find(project, 'reviewer'),
        ).pipe(
          Effect.result,
          Effect.provide(agentDefinitionsLayer(home)),
          Effect.provideService(FileSystem.FileSystem, grown),
        )
      }),
  )

  expect(delivered).toBe(65_537)
  expect(Result.isFailure(found) ? found.failure.message : found).toContain('larger than 64 KiB')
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
