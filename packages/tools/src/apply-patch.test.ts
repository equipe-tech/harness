import { expect, test } from 'bun:test'
import { existsSync, readdirSync } from 'node:fs'
import { cp, lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect } from 'effect'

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

const apply = (patch: string, cwd: string) =>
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
      Effect.provide(FileMutationLocks.layer),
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
