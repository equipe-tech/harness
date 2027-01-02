import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, FileSystem, Layer, Option } from 'effect'

import { installBoardSchema } from './board-schema.ts'
import { createBranch, git } from './git-checkout.ts'
import { archivedAndCleaned, run } from './scenario.test-utils.ts'
import { directedBoard, approveTeam } from './team-board.fixture.ts'
import { ThreadArchive, threadArchiveLayer } from './thread-archive.ts'
import { ThreadExecution } from './thread-execution.ts'
import { commit } from './worktree-placement.fixture.ts'
import { WorktreeReclaim, worktreeReclaimLayer } from './worktree-reclaim.ts'

const archived = Effect.fnUntraced(function* (mode: string) {
  const team = yield* directedBoard
  const { project, directory, group, asSource, plan } = team
  const { authority, execution, catalog } = yield* team.server()
  const fs = yield* FileSystem.FileSystem
  const root = join(yield* fs.realPath(directory), 'worktrees')
  const cwd = join(root, 'feature')

  yield* git(project, ['init', '-q', '--initial-branch=main'])

  yield* git(project, [...commit, '--allow-empty', '-qm', 'Initial'])

  const head = yield* git(project, ['rev-parse', 'HEAD'])
  const token = 'harness-placement-feature'

  yield* createBranch(project, 'refs/heads/feature', head, token)

  yield* git(project, ['worktree', 'add', '-q', cwd, 'feature'])

  const id = yield* catalog.create({
    project,
    cwd,
    group,
    model: 'stub',
    thinking: 'low',
    speed: 'standard',
    systemPrompt: '',
    ...(mode === 'missing' && { automaticBranch: { branch: 'feature', head, token } }),
  })

  const { archives } = catalog

  const open = yield* Effect.cached(asSource(approveTeam(team, plan('open'))).pipe(Effect.orDie))

  const services = yield* Layer.build(
    threadArchiveLayer(authority).pipe(
      Layer.provide(Layer.succeed(ThreadExecution, execution)),
      Layer.provideMerge(worktreeReclaimLayer(() => root)),
      Layer.provide(
        Layer.succeed(ThreadCatalog, {
          ...catalog,
          archives: {
            ...archives,
            checkUnarchive: (thread, confirmed) =>
              archives.checkUnarchive(thread, confirmed).pipe(Effect.tap(open)),
          },
        }),
      ),
    ),
  )

  const archive = Context.get(services, ThreadArchive)
  const reclaim = Context.get(services, WorktreeReclaim)

  if (mode === 'snapshot') {
    yield* fs.writeFileString(join(cwd, 'draft'), 'saved')
  }

  if (mode === 'missing') {
    yield* reclaim.configure({ hours: 'Keep', snapshotChanges: false })

    yield* archivedAndCleaned(archive, id)

    yield* git(project, ['worktree', 'remove', cwd])
  } else {
    yield* reclaim.configure({ hours: 0, snapshotChanges: true })

    yield* archivedAndCleaned(archive, id)
  }

  expect(yield* fs.exists(cwd)).toBe(false)

  const saved = yield* archives.reclaimed(cwd)

  const restore = archive.unarchive(id).pipe(Effect.flip)

  return { id, cwd, project, fs, catalog, saved, restore, open, archive, team, sql: team.sql }
})

test.each(['clean', 'snapshot', 'missing'])(
  'a confirmed restore into a Board brings back a %s checkout, and a stale one creates nothing',
  (mode) =>
    run(
      Effect.gen(function* () {
        const { id, cwd, fs, catalog, open, archive, team } = yield* archived(mode)
        const { room, source, target } = team

        yield* open

        const stale = { room, readers: [source] }

        expect(yield* Effect.flip(archive.unarchive(id, stale))).toMatchObject({
          reason: 'DeletionChanged',
        })

        expect(yield* fs.exists(cwd)).toBe(false)

        yield* archive.unarchive(id, { room, readers: [source, target] })

        expect(yield* fs.exists(join(cwd, 'draft'))).toBe(mode === 'snapshot')
        expect(yield* fs.exists(cwd)).toBe(true)
        expect(Option.getOrThrow(yield* catalog.find(id)).archivedAt).toBeNull()
      }),
    ),
)

test.each(['clean', 'snapshot', 'missing'])(
  'undoes a newly created %s checkout if a Board opens after restore preflight',
  (mode) =>
    run(
      Effect.gen(function* () {
        const { id, cwd, project, fs, catalog, saved, restore, sql } = yield* archived(mode)

        yield* restore

        expect(yield* sql`SELECT count(*) FROM team_boards`.values).toEqual([[1]])
        expect(yield* fs.exists(cwd)).toBe(false)

        expect(yield* git(project, ['worktree', 'list', '--porcelain'])).not.toContain(
          'refs/heads/feature',
        )

        expect(yield* catalog.archives.reclaimed(cwd)).toEqual(saved)
        expect(Option.getOrThrow(yield* catalog.find(id)).archivedAt).toBeNumber()
      }),
    ),
)

test('preserves a checkout already present when Board activation is refused', () =>
  run(
    Effect.gen(function* () {
      const { id, cwd, project, fs, catalog, saved, restore } = yield* archived('clean')

      yield* git(project, ['worktree', 'add', '-q', cwd, 'feature'])

      yield* restore

      expect(yield* fs.exists(cwd)).toBe(true)
      expect(yield* git(cwd, ['branch', '--show-current'])).toBe('feature')
      expect(yield* catalog.archives.reclaimed(cwd)).toEqual(saved)
      expect(Option.getOrThrow(yield* catalog.find(id)).archivedAt).toBeNumber()
    }),
  ))

test('reopening the catalog drops abandoned reservations but holds admission through snapshot transfer', () =>
  run(
    Effect.gen(function* () {
      const team = yield* directedBoard
      const { target, sql, room, group, project } = team
      const { catalog } = yield* team.server()

      yield* catalog.archives.archive(target, 1)

      yield* sql`INSERT INTO board_reservations(thread_id, action, server) VALUES (${target}, 'Restore', 'old')`

      yield* installBoardSchema(sql)

      const open = sql`INSERT INTO team_boards(room, objective, project, group_id, origin, revision, slots) VALUES (${room}, 'build', ${project}, ${group}, 'origin', 0, 8)`

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* catalog.archives.reserveRestore(target)

          yield* installBoardSchema(sql)

          expect(yield* Effect.flip(open)).toMatchObject({ _tag: 'SqlError' })
        }),
      )

      yield* open

      expect(yield* sql`SELECT room FROM team_boards`.values).toEqual([[room]])
    }),
  ))
