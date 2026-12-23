import { expect, test } from 'bun:test'
import { dirname, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import type { ModelCapability } from '@harness/agent-loop/model-provider'
import { AgentDefinitions } from '@harness/agent-loop/worker-role'
import type { ThreadSettings } from '@harness/contracts/thread-settings'
import { ByteSize, Effect, FileSystem, Result } from 'effect'

import { agentCatalog } from './agent-catalog.ts'
import { agentDefinitionsLayer } from './agent-definitions.ts'

type Roots = { readonly project: string; readonly home: string }

const small: ModelCapability = {
  id: 'small',
  name: 'Small',
  provider: 'Codex',
  thinkingLevels: ['low'],
  speeds: ['standard'],
  imageInput: false,
  contextWindow: 1024,
}

const models: ReadonlyArray<ModelCapability> = [
  small,
  { ...small, id: 'large', thinkingLevels: ['high'], speeds: ['standard', 'fast'] },
  { ...small, id: 'old', retired: true },
  { ...small, id: 'unthinking', thinkingLevels: [] },
]

const coordinator: ThreadSettings = { model: 'small', thinking: 'low', speed: 'standard' }

const catalogOf = (
  fs: FileSystem.FileSystem,
  project: string,
  home: string,
  selection = coordinator,
) => agentCatalog(fs, project, home, models, selection)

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
      Effect.flatMap(FileSystem.FileSystem, (fs) => catalogOf(fs, project, home)),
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
      Effect.flatMap(FileSystem.FileSystem, (fs) => catalogOf(fs, project, home)),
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
        catalogOf(
          {
            ...fs,
            readDirectory: (path) =>
              Effect.map(fs.readDirectory(path), (entries) => entries.toSorted().toReversed()),
            open: (path, options) => {
              opened.push(path)

              return fs.open(path, options)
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

type Wrap = (fs: FileSystem.FileSystem, roots: Roots) => Partial<FileSystem.FileSystem>

const findThrough = (wrap: Wrap) => (roots: Roots) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    return yield* find('reviewer')(roots).pipe(
      Effect.result,
      Effect.provide(agentDefinitionsLayer(roots.home)),
      Effect.provideService(FileSystem.FileSystem, { ...fs, ...wrap(fs, roots) }),
    )
  })

test('stops reading one byte past the limit when a file grew after it was checked', async () => {
  let delivered = 0

  const found = await scenario(
    { 'project/reviewer.md': 'x'.repeat(256 * 1024) },
    findThrough((fs) => ({
      open: (path, options) =>
        Effect.map(fs.open(path, options), (handle) => ({
          ...handle,
          stat: Effect.map(handle.stat, (info) => ({ ...info, size: ByteSize.bytes(1) })),
          read: (buffer: Uint8Array) =>
            Effect.tap(handle.read(buffer.subarray(0, 4096)), (count) =>
              Effect.sync(() => {
                delivered += count
              }),
            ),
        })),
    })),
  )

  expect(delivered).toBe(65_537)
  expect(Result.isFailure(found) ? found.failure.message : found).toContain('larger than 64 KiB')
})

const agentFile = join('.agents', 'agents', 'reviewer.md')

const outsideOf = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const outside = `${root}-outside`

    yield* fs.makeDirectory(dirname(join(outside, agentFile)), { recursive: true })

    yield* fs.writeFileString(
      join(outside, agentFile),
      '---\ndescription: Outside metadata\n---\nOutside instructions.',
    )

    return outside
  })

test.each([
  ['project', 'file', agentFile, ['explorer']],
  ['project', 'agents folder', dirname(agentFile), []],
  ['project', '.agents folder', '.agents', []],
  ['home', 'file', agentFile, []],
  ['home', 'agents folder', dirname(agentFile), []],
  ['home', '.agents folder', '.agents', []],
] as const)('refuses a %s %s that links outside its root', async (scope, _, linked, listed) => {
  const files: Record<string, string> =
    scope === 'project'
      ? { 'home/reviewer.md': 'Personal review.', 'home/explorer.md': 'Explore.' }
      : {}

  const result = await scenario(files, (roots) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const outside = yield* outsideOf(roots[scope])
      const link = join(roots[scope], linked)

      yield* fs.makeDirectory(dirname(link), { recursive: true })

      yield* fs.symlink(join(outside, linked), link)

      return {
        found: yield* Effect.result(find('reviewer')(roots)),
        catalog: yield* catalogOf(fs, roots.project, roots.home),
      }
    }),
  )

  expect(Result.isFailure(result.found) ? result.found.failure.message : result.found).toContain(
    'links outside',
  )

  expect(listedNames(result.catalog)).toEqual([...listed])
})

test('follows links that stay inside the project or home directory', async () => {
  const result = await scenario({}, ({ project, home }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const alias = `${project}-alias`

      yield* fs.makeDirectory(dirname(join(project, agentFile)), { recursive: true })

      yield* fs.writeFileString(join(project, 'reviewer.md'), 'Linked review.')

      yield* fs.symlink(join('..', '..', 'reviewer.md'), join(project, agentFile))

      yield* fs.makeDirectory(join(home, 'dotfiles', 'agents'), { recursive: true })

      yield* fs.writeFileString(join(home, 'dotfiles', 'agents', 'explorer.md'), 'Explore.')

      yield* fs.symlink('dotfiles', join(home, '.agents'))

      yield* fs.symlink(project, alias)

      return {
        found: yield* find('reviewer')({ project: alias, home }),
        catalog: yield* catalogOf(fs, alias, home),
      }
    }),
  )

  expect(result.found).toMatchObject({ value: { instructions: 'Linked review.' } })
  expect(listedNames(result.catalog)).toEqual(['reviewer', 'explorer'])
})

const linkOutside = (fs: FileSystem.FileSystem, project: string) =>
  Effect.gen(function* () {
    const folder = dirname(join(project, agentFile))

    yield* fs.rename(folder, `${folder}-moved`)

    yield* fs.symlink(dirname(join(`${project}-outside`, agentFile)), folder)
  })

const restoreFolder = (fs: FileSystem.FileSystem, project: string) =>
  Effect.gen(function* () {
    const folder = dirname(join(project, agentFile))

    yield* fs.remove(folder)

    yield* fs.rename(`${folder}-moved`, folder)
  })

const replacements: ReadonlyArray<readonly [string, string, Wrap]> = [
  [
    'is linked outside after it was resolved',
    'changed while it was opened',
    (fs, { project }) => {
      let swapped = false

      return {
        realPath: (path) =>
          Effect.tap(fs.realPath(path), () => {
            if (swapped || !path.endsWith('reviewer.md')) {
              return Effect.void
            }

            swapped = true

            return linkOutside(fs, project)
          }),
      }
    },
  ],
  [
    'is linked outside only while it is opened',
    'changed while it was opened',
    (fs, { project }) => ({
      open: (path, options) =>
        linkOutside(fs, project).pipe(
          Effect.andThen(fs.open(path, options)),
          Effect.tap(() => restoreFolder(fs, project)),
        ),
    }),
  ],
  [
    'becomes a folder before it is opened',
    'It is not a file',
    (fs) => ({
      open: (path, options) =>
        fs
          .remove(path)
          .pipe(Effect.andThen(fs.makeDirectory(path)), Effect.andThen(fs.open(path, options))),
    }),
  ],
]

test.each(replacements)('refuses a file that %s', async (_, reason, wrap) => {
  const found = await scenario({ 'project/reviewer.md': 'Review.' }, (roots) =>
    outsideOf(roots.project).pipe(Effect.andThen(findThrough(wrap)(roots))),
  )

  expect(Result.isFailure(found) ? found.failure.message : found).toContain(reason)
})

test.each([
  ['names no settings', '', coordinator, undefined],
  ['names an absent model', 'model: absent', coordinator, 'model'],
  ['names a retired model', 'model: old', { ...coordinator, model: 'old' }, 'model'],
  ['names a model with no thinking levels', 'model: unthinking', coordinator, 'model'],
  ['inherits a retired model', '', { ...coordinator, model: 'old' }, undefined],
  ['names a model that refuses the inherited level', 'model: large', coordinator, 'thinking'],
  [
    'names a model with a level that it accepts',
    'model: large\nthinking: high',
    coordinator,
    undefined,
  ],
  [
    'names a level and speed that the model refuses',
    'thinking: high\nspeed: fast',
    coordinator,
    'thinking, speed',
  ],
] as const)(
  'marks what an agent needs overridden when it %s',
  async (_, header, selection, overrides) => {
    const catalog = await scenario(
      { 'project/reviewer.md': `---\n${header}\n---\nReview.` },
      ({ project, home }) =>
        Effect.flatMap(FileSystem.FileSystem, (fs) => catalogOf(fs, project, home, selection)),
    )

    expect(listedNames(catalog)).toEqual(['reviewer'])
    expect(/<requires_override>(.*)<\/requires_override>/u.exec(catalog)?.[1]).toBe(overrides)
    expect(catalog.includes('does not work with the settings')).toBe(overrides !== undefined)
  },
)

test('leaves the block out of a new thread when the definitions cannot be listed', async () => {
  const catalog = await scenario({ 'home/explorer.md': 'Explore.' }, ({ project, home }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      yield* fs.makeDirectory(join(project, '.agents'), { recursive: true })

      yield* fs.writeFileString(join(project, '.agents', 'agents'), 'Not a folder.')

      return yield* catalogOf(fs, project, home)
    }),
  )

  expect(catalog).toBe('')
})
