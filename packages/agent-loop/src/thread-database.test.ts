import { expect, test } from 'bun:test'
import { dirname, join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Effect, FileSystem } from 'effect'

import { canonicalDatabase } from './thread-database.ts'

test('the database path stays stable when missing directories below a symlink are created', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
    const physical = join(root, 'physical')
    const target = join('alias', 'new', 'state', 'threads.sqlite')
    const database = join(root, target)
    const expected = join(physical, 'new', 'state', 'threads.sqlite')
    const link = join(root, 'linked.sqlite')

    yield* fs.makeDirectory(physical)

    yield* fs.symlink(physical, join(root, 'alias'))

    yield* fs.symlink(target, link)

    expect(yield* canonicalDatabase(database)).toBe(expected)
    expect(yield* canonicalDatabase(link)).toBe(expected)

    yield* fs.makeDirectory(dirname(database), { recursive: true })

    expect(yield* canonicalDatabase(database)).toBe(expected)

    yield* fs.writeFileString(database, '')

    expect(yield* canonicalDatabase(database)).toBe(expected)
    expect(yield* canonicalDatabase(link)).toBe(expected)
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))
