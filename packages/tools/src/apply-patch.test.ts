import { expect, test } from 'bun:test'
import { existsSync, readdirSync } from 'node:fs'
import {
  chmod,
  cp,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  truncate,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect, Layer } from 'effect'

import { makeApplyPatch } from './apply-patch.ts'
import { FileMutationLocks } from './file-mutation-locks.ts'

const scenarios = join(import.meta.dir, 'codex-patch/fixtures/scenarios')
const partialFailure = '015_failure_after_partial_success_leaves_changes'
const invalidHunk = '013_rejects_invalid_hunk_header'

const codexErrors = {
  '005_rejects_empty_patch': /^No files were modified\.$/,
  '007_rejects_missing_file_delete': /^Failed to delete file .*missing\.txt$/,
  '008_rejects_empty_update_hunk':
    /^Invalid patch hunk on line 2: Update file hunk for path 'foo\.txt' is empty$/,
  '009_requires_existing_file_for_update':
    /^Failed to read file to update .*missing\.txt: No such file or directory \(os error 2\)$/,
  '012_delete_directory_fails': /^Failed to delete file .*dir$/,
}

const apply = (patch: string, cwd: string, locks = FileMutationLocks.layer) =>
  Effect.runPromise(
    makeApplyPatch.pipe(
      Effect.flatMap((tool) => tool.prepare({ input: patch })),
      Effect.flatMap((invoke) =>
        invoke({
          workingDirectory: cwd,
          threadId: ThreadId.make('scenario'),
          runId: RunId.make('run'),
          toolCallId: ToolCallId.make('patch'),
        }),
      ),
      Effect.provide(locks),
      Effect.result,
    ),
  )

const withWorkspace = async <A>(run: (cwd: string) => Promise<A>) => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-apply-patch-'))

  try {
    return await run(cwd)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

const applyBody = (body: string, cwd: string) =>
  apply(`*** Begin Patch\n${body}\n*** End Patch`, cwd)

type Snapshot = ReadonlyArray<readonly [name: string, content: Buffer | Snapshot]>

const snapshot = async (directory: string): Promise<Snapshot> => {
  const entries = await readdir(directory, { withFileTypes: true })

  return Promise.all(
    entries
      .toSorted((left, right) => left.name.localeCompare(right.name))
      .map(async (entry) => {
        const path = join(directory, entry.name)

        return [entry.name, entry.isDirectory() ? await snapshot(path) : await readFile(path)]
      }),
  )
}

const runScenario = (name: string) =>
  withWorkspace(async (cwd) => {
    const input = join(scenarios, name, 'input')

    if (existsSync(input)) {
      await cp(input, cwd, { recursive: true })
    }

    const patch = await readFile(join(scenarios, name, 'patch.txt'), 'utf8')

    const result = await apply(patch, cwd)

    return { result, files: await snapshot(cwd) }
  })

for (const entry of readdirSync(scenarios, { withFileTypes: true })) {
  if (!entry.isDirectory() || entry.name === partialFailure) {
    continue
  }

  const expectedOutcome = /rejects|fails|requires_existing_file/.test(entry.name)
    ? 'Failure'
    : 'Success'

  test(`matches the Codex bytes for ${entry.name}`, async () => {
    const { files, result } = await runScenario(entry.name)

    expect(result._tag).toBe(expectedOutcome)

    expect(files).toEqual(await snapshot(join(scenarios, entry.name, 'expected')))
  })
}

for (const [name, message] of Object.entries(codexErrors)) {
  test(`reports the Codex diagnostic for ${name}`, async () => {
    const { result } = await runScenario(name)

    expect(result).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'ToolFailure', message: expect.stringMatching(message) },
    })
  })
}

test('leaves no files behind when a later operation fails validation', async () => {
  const { result, files } = await runScenario(partialFailure)

  expect(result).toMatchObject({
    _tag: 'Failure',
    failure: {
      _tag: 'ToolFailure',
      message: expect.stringMatching(
        /^Failed to read file to update .*missing\.txt: No such file or directory \(os error 2\)$/,
      ),
    },
  })

  expect(files).toEqual([])
})

test('reports the invalid patch line and valid operations to the model', async () => {
  const { result } = await runScenario(invalidHunk)

  expect(result).toMatchObject({
    _tag: 'Failure',
    failure: {
      _tag: 'ToolFailure',
      message:
        "Invalid patch hunk on line 2: '*** Frobnicate File: foo' is not a valid hunk header. Valid hunk headers: '*** Add File: {path}', '*** Delete File: {path}', '*** Update File: {path}'",
    },
  })
})

const update = (body: string) => `*** Update File: fixture.txt\n${body}`

const patchFixture = (original: string, body: string) =>
  withWorkspace(async (cwd) => {
    const path = join(cwd, 'fixture.txt')

    await writeFile(path, original)

    const result = await applyBody(update(body), cwd)

    return { result, contents: await readFile(path, 'utf8') }
  })

test('matches a patch context line despite trailing whitespace', async () => {
  const { result, contents } = await patchFixture('anchor  \t\nold\n', '@@\n anchor\n-old\n+new')

  expect(result._tag).toBe('Success')
  expect(contents).toBe('anchor  \t\nnew\n')
})

test('matches ASCII patch context against Unicode punctuation without rewriting it', async () => {
  const { result, contents } = await patchFixture(
    '“anchor”\u2014start\nold\n',
    '@@\n "anchor"-start\n-old\n+new',
  )

  expect(result._tag).toBe('Success')
  expect(contents).toBe('“anchor”\u2014start\nnew\n')
})

test('preserves blank and whitespace-only context around update chunks', async () => {
  const { result, contents } = await patchFixture(
    '\nfirst\n \nsecond\n',
    '\n@@\n-first\n+FIRST\n  \n@@\n-second\n+SECOND',
  )

  expect(result._tag).toBe('Success')
  expect(contents).toBe('\nFIRST\n \nSECOND\n')
})

test('tolerates a leading end-of-file marker before an update chunk', async () => {
  const { result, contents } = await patchFixture('old\n', '*** End of File\n@@\n-old\n+new')

  expect(result._tag).toBe('Success')
  expect(contents).toBe('new\n')
})

test('preserves lone carriage returns as source file endings', async () => {
  const { result, contents } = await patchFixture('keep\rold', '@@\n-old\n+new')

  expect(result._tag).toBe('Success')
  expect(contents).toBe('keep\rnew\r')
})

test('does not split patch input on a lone carriage return', () =>
  withWorkspace(async (cwd) => {
    const result = await applyBody('*** Add File: fixture.txt\n+a\rb', cwd)

    expect(result._tag).toBe('Success')

    expect(await readFile(join(cwd, 'fixture.txt'), 'utf8')).toBe('a\rb\n')
  }))

test('patches valid UTF-8 containing NUL without losing it', async () => {
  const { result, contents } = await patchFixture(
    'anchor\u0000keep\nold\n',
    '@@\n anchor\u0000keep\n-old\n+new',
  )

  expect(result._tag).toBe('Success')
  expect(contents).toBe('anchor\u0000keep\nnew\n')
})

test('rejects invalid UTF-8 without changing the file', () =>
  withWorkspace(async (cwd) => {
    const path = join(cwd, 'fixture.txt')
    const original = Buffer.from([255, 10])

    await writeFile(path, original)

    const result = await applyBody(update('@@\n+new'), cwd)

    expect(result).toMatchObject({
      _tag: 'Failure',
      failure: { message: expect.stringContaining('stream did not contain valid UTF-8') },
    })

    expect(await readFile(path)).toEqual(original)
  }))

test('rejects a move to the source and leaves it unchanged', async () => {
  const { result, contents } = await patchFixture(
    'old\n',
    '*** Move to: ./fixture.txt\n@@\n-old\n+new',
  )

  expect(result).toMatchObject({
    _tag: 'Failure',
    failure: { message: 'Move destination is the source: ./fixture.txt' },
  })

  expect(contents).toBe('old\n')
})

test('deletes a file and adds a child under its former path in one patch', () =>
  withWorkspace(async (cwd) => {
    await writeFile(join(cwd, 'parent'), 'old\n')

    const result = await applyBody(
      '*** Delete File: parent\n*** Add File: parent/nested/child.txt\n+new',
      cwd,
    )

    expect(result._tag).toBe('Success')

    expect(await snapshot(cwd)).toEqual([
      ['parent', [['nested', [['child.txt', Buffer.from('new\n')]]]]],
    ])
  }))

test('updates through a symlink and deletes only the link', () =>
  withWorkspace(async (cwd) => {
    const target = join(cwd, 'target')
    const alias = join(cwd, 'alias')

    await writeFile(target, 'old\n')

    await symlink('target', alias)

    const updateResult = await applyBody('*** Update File: alias\n@@\n-old\n+new', cwd)

    expect(updateResult._tag).toBe('Success')

    expect((await lstat(alias)).isSymbolicLink()).toBe(true)

    const deleteResult = await applyBody('*** Delete File: alias', cwd)

    expect(deleteResult._tag).toBe('Success')

    expect(await snapshot(cwd)).toEqual([['target', Buffer.from('new\n')]])
  }))

const movePatch = (source: string, destination: string) =>
  `*** Update File: ${source}\n*** Move to: ${destination}\n@@\n-old\n+new`

test('moves private contents with the source mode', () =>
  withWorkspace(async (cwd) => {
    const source = join(cwd, 'private')
    const destination = join(cwd, 'moved')

    await writeFile(source, 'old\n', { mode: 0o600 })

    const result = await applyBody(movePatch('private', 'moved'), cwd)

    expect(result._tag).toBe('Success')

    expect(await readFile(destination, 'utf8')).toBe('new\n')

    expect((await stat(destination)).mode & 0o777).toBe(0o600)
  }))

test('rejects an overwrite that would widen moved file permissions', () =>
  withWorkspace(async (cwd) => {
    const source = join(cwd, 'private')
    const destination = join(cwd, 'public')

    await writeFile(source, 'old\n', { mode: 0o600 })

    await writeFile(destination, 'public\n')

    await chmod(destination, 0o644)

    const result = await applyBody(movePatch('private', 'public'), cwd)

    expect(result).toMatchObject({
      _tag: 'Failure',
      failure: { message: expect.stringContaining('different access permissions') },
    })

    expect(await snapshot(cwd)).toEqual([
      ['private', Buffer.from('old\n')],
      ['public', Buffer.from('public\n')],
    ])
  }))

test('updates an owner-only executable in place so its hard link still sees the edit', () =>
  withWorkspace(async (cwd) => {
    const file = join(cwd, 'fixture.txt')
    const alias = join(cwd, 'alias')

    await writeFile(file, 'old\n', { mode: 0o700 })

    await link(file, alias)

    const result = await applyBody(update('@@\n-old\n+new'), cwd)

    expect(result._tag).toBe('Success')

    expect((await stat(file)).mode & 0o777).toBe(0o700)

    expect(await readFile(alias, 'utf8')).toBe('new\n')
  }))

test('rejects a move whose symlink destination would be left dangling', () =>
  withWorkspace(async (cwd) => {
    await writeFile(join(cwd, 'source'), 'old\n')

    await symlink('source', join(cwd, 'destination'))

    const result = await applyBody(movePatch('source', 'destination'), cwd)

    expect(result).toMatchObject({
      _tag: 'Failure',
      failure: { message: expect.stringContaining('Move destination is the source') },
    })

    expect(await readFile(join(cwd, 'source'), 'utf8')).toBe('old\n')

    expect(await readlink(join(cwd, 'destination'))).toBe('source')
  }))

test('follows a directory symlink before resolving its parent component', () =>
  withWorkspace(async (cwd) => {
    await mkdir(join(cwd, 'nested', 'deep'), { recursive: true })

    await writeFile(join(cwd, 'nested', 'fixture.txt'), 'old\n')

    await writeFile(join(cwd, 'fixture.txt'), 'old\n')

    await symlink('nested/deep', join(cwd, 'directory-link'))

    await symlink('directory-link/../fixture.txt', join(cwd, 'target-link'))

    const result = await applyBody('*** Update File: target-link\n@@\n-old\n+new', cwd)

    expect(result._tag).toBe('Success')

    expect(await readFile(join(cwd, 'nested', 'fixture.txt'), 'utf8')).toBe('new\n')

    expect(await readFile(join(cwd, 'fixture.txt'), 'utf8')).toBe('old\n')
  }))

test('deletes a symlink loop entry without following its target', () =>
  withWorkspace(async (cwd) => {
    await symlink('loop', join(cwd, 'loop'))

    const result = await applyBody('*** Delete File: loop', cwd)

    expect(result._tag).toBe('Success')

    expect(await readdir(cwd)).toEqual([])
  }))

test('anchors an empty EOF fallback at the end rather than the start', async () => {
  const { result, contents } = await patchFixture('original\n', '@@\n \n+tail\n*** End of File')

  expect(result._tag).toBe('Success')
  expect(contents).toBe('original\n\ntail\n')
})

test('rejects an oversized patch target before changing any file', () =>
  withWorkspace(async (cwd) => {
    await writeFile(join(cwd, 'large'), '')

    await truncate(join(cwd, 'large'), 5 * 1024 * 1024)

    const result = await applyBody(
      '*** Add File: new.txt\n+new\n*** Update File: large\n@@\n+extra',
      cwd,
    )

    expect(result).toMatchObject({
      _tag: 'Failure',
      failure: { message: expect.stringContaining('Patch byte budget exceeded reading') },
    })

    expect(await readdir(cwd)).toEqual(['large'])

    expect((await stat(join(cwd, 'large'))).size).toBe(5 * 1024 * 1024)
  }))

test('reacquires locks if a waiting patch resolves to a different file', () =>
  withWorkspace(async (cwd) => {
    const alias = join(cwd, 'alias')
    const before = join(cwd, 'before')
    const after = join(cwd, 'after')

    await writeFile(before, 'old\n')

    await writeFile(after, 'old\n')

    await symlink('before', alias)

    const target = await realpath(after)

    const reacquired = new Array<string>()
    let swapped = false

    const locks = Layer.effect(
      FileMutationLocks,
      Effect.map(FileMutationLocks, (underlying) => ({
        withPaths: (keys, work) =>
          underlying.withPaths(
            keys,
            Effect.gen(function* () {
              if (!swapped) {
                swapped = true

                yield* Effect.promise(async () => {
                  await unlink(alias)

                  await symlink('after', alias)
                })
              }

              const outcome = yield* work

              if (!keys.includes(target)) {
                reacquired.push(yield* Effect.promise(() => readFile(after, 'utf8')))
              }

              return outcome
            }),
          ),
      })),
    ).pipe(Layer.provide(FileMutationLocks.layer))

    const result = await apply(
      '*** Begin Patch\n*** Update File: alias\n@@\n-old\n+new\n*** End Patch',
      cwd,
      locks,
    )

    expect(result._tag).toBe('Success')
    expect(reacquired).toEqual(['old\n'])

    expect(await readFile(after, 'utf8')).toBe('new\n')

    expect(await readFile(before, 'utf8')).toBe('old\n')
  }))
