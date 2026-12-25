import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { Effect, FileSystem } from 'effect'

import { insideReservedFolder } from './reserved-folders.ts'

test('sees a reserved folder behind links whose target does not exist yet', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped()
    const inside = (path: string) => insideReservedFolder(fs, home, join(home, path))

    yield* fs.symlink('.agents/skills/new', join(home, 'direct'))

    yield* fs.symlink('direct', join(home, 'chained'))

    yield* fs.symlink('projects/new', join(home, 'harmless'))

    yield* fs.symlink('loop', join(home, 'loop'))

    expect(yield* inside('direct')).toBe(true)
    expect(yield* inside('chained/app')).toBe(true)
    expect(yield* inside('harmless/app')).toBe(false)
    expect(yield* inside('loop/app')).toBe(false)
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))
