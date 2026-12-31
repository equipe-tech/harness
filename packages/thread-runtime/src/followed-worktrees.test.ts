import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Option } from 'effect'

import { ThreadCatalog, threadCatalogLayer } from './thread-runtime.ts'
import { startProject, runScenario } from './thread-starts.fixture.ts'

const target = { project: '/project', path: '/feature' }

const placed = (catalog: ThreadCatalog['Service'], id: ThreadId) =>
  Effect.map(catalog.find(id), (found) => {
    const { cwd, project } = Option.getOrThrow(found)

    return { cwd, project }
  })

test('a refused final check moves nobody and lets the thread follow later', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, thread } = yield* startProject
      const id = yield* catalog.create({ ...thread, project: undefined })
      const worker = ThreadId.make('worker')

      yield* catalog.prepareWorker(worker, id)

      const refused = yield* Effect.flip(
        catalog.followedWorktrees.follow(
          { ...target, id },
          Effect.fail(new WorkspaceError({ reason: 'WorktreeConflict' })),
        ),
      )

      expect(refused).toMatchObject({ _tag: 'ThreadCatalogError', operation: 'update' })

      for (const member of [id, worker]) {
        expect(yield* placed(catalog, member)).toEqual({ cwd: '/project', project: null })
      }

      expect(yield* catalog.followedWorktrees.includes(id, '/feature')).toBe(false)
      expect(yield* catalog.followedWorktrees.follow({ ...target, id }, Effect.void)).toBe(true)
    }),
  ))

test('a reopened catalog still refuses a path that the thread already followed', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, filename, thread } = yield* startProject
      const id = yield* catalog.create({ ...thread, project: undefined })

      expect(yield* catalog.followedWorktrees.follow({ ...target, id }, Effect.void)).toBe(true)
      expect(yield* catalog.followedWorktrees.leave({ ...target, id })).toBe(true)

      const reopened = yield* ThreadCatalog.pipe(
        Effect.provide(yield* Layer.build(Layer.fresh(threadCatalogLayer(filename)))),
      )

      expect(yield* reopened.followedWorktrees.includes(id, '/feature')).toBe(true)
      expect(yield* reopened.followedWorktrees.follow({ ...target, id }, Effect.void)).toBe(false)
      expect(yield* placed(reopened, id)).toEqual({ cwd: '/project', project: null })
    }),
  ))
