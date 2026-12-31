import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Effect, Exit, FileSystem } from 'effect'

import { publishStaged, tableDigests } from './writer-trace.ts'

const published = (complete: boolean, existing?: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const output = join(directory, 'capture.trace')

    if (existing !== undefined) {
      yield* fs.writeFileString(output, existing)
    }

    const result = yield* Effect.exit(
      publishStaged(output, (staged) =>
        Effect.gen(function* () {
          yield* fs.writeFileString(staged, 'recorded')

          yield* fs.chmod(staged, 0o644)

          if (!complete) {
            return yield* Effect.fail('benchmark failed')
          }
        }),
      ),
    )

    const files = yield* fs.readDirectory(directory)

    const saved = yield* Effect.forEach(files, (name) =>
      Effect.gen(function* () {
        const { mode } = yield* fs.stat(join(directory, name))

        return { name, mode: mode & 0o777, text: yield* fs.readFileString(join(directory, name)) }
      }),
    )

    return { result, saved }
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise)

test('a benchmark that fails after its trace was staged leaves no file', async () => {
  const { result, saved } = await published(false)

  expect(result).toEqual(Exit.fail('benchmark failed'))

  expect(saved).toEqual([])
})

test('a published trace is readable only by its owner', async () => {
  const { saved } = await published(true)

  expect(saved).toEqual([{ name: 'capture.trace', mode: 0o600, text: 'recorded' }])
})

test('a file that appeared during the benchmark is kept', async () => {
  const { result, saved } = await published(true, 'snapshot')

  expect(result._tag).toBe('Failure')

  expect(saved).toMatchObject([{ name: 'capture.trace', text: 'snapshot' }])
})

const digest = (...values: ReadonlyArray<string>) => {
  using db = new Database(':memory:')

  db.run('CREATE TABLE "odd ""name" ("a ""value")')

  for (const value of values) {
    db.run(`INSERT INTO "odd ""name" VALUES (${value})`)
  }

  return tableDigests(db)['odd "name']
}

test.each([
  ['an integer and an equal real', '1', '1.0'],
  ['integers above the safe range', '9007199254740992', '9007199254740993'],
  ['adjacent reals', '0.1', '0.10000000000000002'],
  ['opposite infinities', '9e999', '-9e999'],
  ['infinity and null', '9e999', 'NULL'],
  ['signed zeros', '0.0', '-0.0'],
  ['text and a blob with the same bytes', "'a'", "x'61'"],
  ['text and null', "'null'", 'NULL'],
  ['text that is not valid UTF-8', "CAST(x'ff' AS TEXT)", "CAST(x'fe' AS TEXT)"],
  ['text after a NUL character', "'a' || char(0) || 'b'", "'a' || char(0) || 'c'"],
  ['blobs', "x'00'", "x'0000'"],
])('a table digest separates %s', (_, left, right) => {
  expect(digest(left)).not.toBe(digest(right))
})

test('a table digest ignores row order but counts repeated rows', () => {
  expect(digest('1', "'a'")).toBe(digest("'a'", '1'))

  expect(digest('1', '1')).not.toBe(digest('1'))
})

test('a private staging directory under a replaceable parent is rejected before writing', async () => {
  const writes: Array<string> = []

  const results = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const outer = yield* fs.makeTempDirectoryScoped()
    const shared = join(outer, 'volume')
    const inner = join(shared, 'private')

    yield* fs.makeDirectory(shared)

    yield* fs.makeDirectory(inner, { mode: 0o700 })

    yield* fs.chmod(shared, 0o777)

    return yield* Effect.forEach([shared, inner], (parent) =>
      Effect.exit(
        publishStaged(join(parent, 'writer.trace'), (staged) => {
          writes.push(staged)

          return Effect.void
        }),
      ),
    )
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise)

  expect(results.map((result) => result._tag)).toEqual(['Failure', 'Failure'])
  expect(writes).toEqual([])
})
