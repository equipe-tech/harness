import { Database } from 'bun:sqlite'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { InputId } from '@harness/contracts/ids'
import { Effect, FileSystem, Layer } from 'effect'
import type { Scope } from 'effect'

import { ThreadCatalog, threadCatalogLayer } from './thread-runtime.ts'

export const runScenario = <E>(scenario: Effect.Effect<void, E, Scope.Scope>) =>
  scenario.pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)

export const startProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped()
  const filename = join(directory, 'threads.sqlite')
  const context = yield* Layer.build(threadCatalogLayer(filename))
  const catalog = yield* ThreadCatalog.pipe(Effect.provide(context))
  const project = '/project'
  const origin = InputId.make('first-input')
  const settings = { project, model: 'fixture', thinking: 'low', speed: 'standard' }

  yield* catalog.addProject(project)

  const reserve = catalog.starts
    .reserve({
      ...settings,
      inputId: origin,
      background: true,
      text: 'Start',
      checkout: { _tag: 'Current' },
    })
    .pipe(Effect.filterOrFail((result) => result._tag === 'Start'))

  return {
    catalog,
    reserve,
    filename,
    thread: { ...settings, cwd: project, origin, systemPrompt: '' },
  }
}).pipe(Effect.provide(BunFileSystem.layer))

export const setCollaboration = (filename: string, value: boolean) =>
  Effect.sync(() => {
    using db = new Database(filename)

    db.run(
      `INSERT INTO workspace_settings (name, value) VALUES ('coordination', ?)
        ON CONFLICT (name) DO UPDATE SET value = excluded.value`,
      [String(value)],
    )
  })
