import { expect, test } from 'bun:test'
import { existsSync, readdirSync } from 'node:fs'
import { cp, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Effect } from 'effect'

import { applyPatch } from './apply-patch.ts'

const scenarios = join(import.meta.dir, 'codex-patch/fixtures/scenarios')
const partialFailure = '015_failure_after_partial_success_leaves_changes'
const invalidHunk = '013_rejects_invalid_hunk_header'

const apply = async (name: string, cwd: string) => {
  const patch = await readFile(join(scenarios, name, 'patch.txt'), 'utf8')

  return Effect.runPromise(
    applyPatch.prepare({ patch }).pipe(
      Effect.flatMap((invoke) => invoke({ workingDirectory: cwd })),
      Effect.result,
    ),
  )
}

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

const runScenario = async (name: string) => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-apply-patch-'))

  const input = join(scenarios, name, 'input')

  try {
    if (existsSync(input)) {
      await cp(input, cwd, { recursive: true })
    }

    const result = await apply(name, cwd)

    return { result, files: await snapshot(cwd) }
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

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

test('leaves no files behind when a later operation fails validation', async () => {
  const { result, files } = await runScenario(partialFailure)

  expect(result).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ToolFailure', message: expect.stringContaining('file not found') },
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
        "Invalid patch at line 2: Expected an Add File, Delete File, or Update File header, got '*** Frobnicate File: foo'.",
    },
  })
})
