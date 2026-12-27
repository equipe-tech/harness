import { basename, dirname, join, resolve } from 'node:path'

import { Effect, FileSystem } from 'effect'

import { instrument } from './instrument.ts'
import type { targets } from './instrument.ts'

export const stageModule = Effect.fnUntraced(function* (path: keyof typeof targets) {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped()
  const source = resolve(import.meta.dir, '../../../..', path)
  const owner = dirname(source)
  const file = join(directory, basename(source))
  const body = yield* fs.readFileString(source)
  const imports = new Bun.Transpiler({ loader: 'ts' }).scanImports(body)

  for (const entry of imports.filter((entry) => entry.path.startsWith('./'))) {
    yield* fs.symlink(join(owner, entry.path), join(directory, entry.path))
  }

  yield* fs.symlink(join(owner, '../node_modules'), join(directory, 'node_modules'))

  yield* fs.symlink(import.meta.dir, join(directory, 'write-runtime'))

  yield* fs.writeFileString(file, instrument(path, body))

  return { directory, owner, file, body }
})
