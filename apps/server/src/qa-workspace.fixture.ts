import { BunServices } from '@effect/platform-bun'
import { ThreadId } from '@harness/contracts/ids'
import { makeCoordination } from '@harness/thread-runtime/coordination'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Clock, Effect } from 'effect'

import { NamingStore } from './naming-settings.ts'

export { BunRuntime } from '@effect/platform-bun'

export const qaPlatform = BunServices.layer

export const seedQaWorkspace = (database: string, project: string, members: number) =>
  Effect.gen(function* () {
    const catalog = yield* ThreadCatalog

    yield* catalog.addProject(project)

    const create = Effect.fnUntraced(function* (key: string, title: string) {
      const id = yield* catalog.create({
        cwd: project,
        startId: ThreadId.make(key),
        model: 'claude-opus-5-6',
        thinking: 'medium',
        speed: 'standard',
        systemPrompt: '',
      })

      yield* catalog.organization.rename(id, title)

      return id
    })

    const threads = yield* Effect.forEach(
      Array.from({ length: members }, (_, index) => index + 1),
      (number) => create('member-' + number, 'Member ' + number),
    )

    const archived = yield* create('archived', 'Archived')

    yield* makeCoordination(database).group({
      action: 'create',
      name: 'QA',
      project,
      threads: [...threads, archived],
    })

    yield* catalog.prepareWorker(ThreadId.make('worker'), ThreadId.make('member-1'))

    yield* catalog.archives.archive(archived, yield* Clock.currentTimeMillis)

    yield* create('outside', 'Outside')

    yield* NamingStore.use((store) => store.update({ field: 'automaticTitles', value: false }, []))
  }).pipe(Effect.provide([threadCatalogLayer(database), NamingStore.sqlite(database)]))
