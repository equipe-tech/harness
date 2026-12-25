import type { Database } from 'bun:sqlite'

import type { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { RunFailure } from '@harness/contracts/thread-event'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, Random } from 'effect'

const settings = { model: 'gpt-6.2-sol', thinking: 'medium', speed: 'standard' }

const allThreads = 'SELECT id FROM threads ORDER BY id'

const project = Random.choice(['/a', '/b', '/c'])

const prefix = Random.choice(['moved', 'a', 'z'])

const position = Random.nextIntBetween(0, 999)

const journalNoise = (count: number) => `
  WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < ${count})
  INSERT INTO workspace_changes (kind, id) SELECT 'Thread', 'thread' FROM ids`

const threadWrites = (
  catalog: ThreadCatalog['Service'],
  store: ThreadStore['Service'],
  external: Database,
  next: () => number,
) => {
  const onThread = <A, E>(write: (id: ThreadId) => Effect.Effect<A, E>, from = allThreads) =>
    Effect.suspend(() => Random.choice(external.query<{ id: string }, []>(from).all())).pipe(
      Effect.flatMap(({ id }) => write(ThreadId.make(id))),
    )

  const finish = (failure?: typeof RunFailure.Type) =>
    onThread(
      Effect.fnUntraced(function* (id) {
        const events = yield* store.read(id)

        const run = yield* Effect.fromNullishOr(
          events.flatMap((event) => (event._tag === 'InputAccepted' ? [event.runId] : [])).at(-1),
        )

        yield* store.append(id, { _tag: 'RunEnded', runId: run, ...(failure && { failure }) })
      }),
      "SELECT thread_id AS id FROM thread_workspace_state WHERE settled_kind = 'Active' ORDER BY 1",
    )

  const create = Effect.fnUntraced(function* (id: string, origin: string, cwd: string) {
    yield* catalog.create({
      ...settings,
      cwd,
      startId: ThreadId.make(id),
      origin: InputId.make(origin),
      systemPrompt: '',
    })
  })

  return {
    onThread,
    create: Effect.gen(function* () {
      const n = next()

      yield* create(`thread-${yield* position}-${n}`, `input-${n}`, yield* project)
    }),
    place: onThread(
      Effect.fnUntraced(function* (id) {
        const start = yield* Effect.fromNullishOr(
          external
            .query<{ origin: string; cwd: string }, [string]>(
              "SELECT origin_input AS origin, json_extract(request, '$.project') AS cwd FROM thread_starts WHERE id = ?",
            )
            .get(id),
        )

        yield* create(id, start.origin, start.cwd)
      }),
      'SELECT id FROM thread_starts WHERE id NOT IN (SELECT id FROM threads) ORDER BY id',
    ),
    addWorker: onThread(
      (id) => catalog.prepareWorker(ThreadId.make(`worker-${next()}`), id),
      'SELECT id FROM threads WHERE coordinator IS NULL ORDER BY id',
    ),
    submit: onThread((id) => {
      const n = next()
      const inputId = InputId.make(`sent-${n}`)

      return store.appendBatch(id, [
        {
          _tag: 'InputQueued',
          inputId,
          text: `Request ${n}`,
          delivery: 'Interrupt',
          attachments: [],
          mentions: [],
        },
        { _tag: 'InputAccepted', inputId, runId: RunId.make(`run-${n}`) },
      ])
    }),
    finish: finish(),
    fail: finish({ reason: 'ProviderFailed', message: 'Stopped' }),
    rename: onThread((id) => catalog.organization.rename(id, `Renamed ${next()}`)),
    pin: onThread((id) => catalog.organization.pin(id, next())),
    unpin: onThread((id) => catalog.organization.pin(id, null)),
    markRead: onThread((id) => catalog.markRead(id, 1000)),
    markUnread: onThread((id) => catalog.organization.markUnread(id)),
    archive: onThread((id) => catalog.archives.archive(id, next())),
    unarchive: onThread(
      (id) => catalog.archives.unarchive(id),
      'SELECT id FROM threads WHERE archived_at IS NOT NULL ORDER BY id',
    ),
    delete: onThread((id) =>
      Effect.flatMap(catalog.deletions.snapshot(id), (members) =>
        catalog.deletions.remove(id, members, null),
      ),
    ),
  }
}

const externalWrites = (
  external: Database,
  onThread: ReturnType<typeof threadWrites>['onThread'],
  next: () => number,
) => {
  const execute = (sql: string) => Effect.sync(() => external.exec(sql))

  const touch = onThread((id) =>
    Effect.sync(() =>
      external.run('UPDATE threads SET title = ? WHERE id = ?', [`Outside ${next()}`, id]),
    ),
  )

  const replaceOwner = (table: 'threads' | 'thread_starts') =>
    Effect.gen(function* () {
      const owners = external
        .query<{ id: string }, []>(
          `SELECT id FROM ${table} WHERE origin_input IS NOT NULL ORDER BY id`,
        )
        .all()

      const from = yield* Random.choice(owners)
      const to = yield* Random.choice(owners.filter((owner) => owner !== from))

      external.run(
        `UPDATE OR REPLACE ${table}
          SET origin_input = (SELECT origin_input FROM ${table} WHERE id = ?1) WHERE id = ?2`,
        [from.id, to.id],
      )
    })

  return {
    move: onThread(
      Effect.fnUntraced(function* (id) {
        external.run('UPDATE threads SET cwd = ?1, project = ?1 WHERE id = ?2', [
          yield* project,
          id,
        ])
      }),
    ),
    reorder: onThread(
      Effect.fnUntraced(function* (id) {
        external.run('UPDATE threads SET id = ? WHERE id = ?', [
          `${yield* prefix}-${yield* position}-${next()}`,
          id,
        ])
      }),
    ),
    replaceThread: replaceOwner('threads'),
    replaceStart: replaceOwner('thread_starts'),
    trimJournal: Effect.andThen(touch, execute(journalNoise(300))),
    expireJournal: Effect.andThen(touch, execute(journalNoise(4400))),
    breakJournal: Effect.andThen(
      Effect.andThen(touch, touch),
      execute(
        'DELETE FROM workspace_changes WHERE sequence = (SELECT max(sequence) - 1 FROM workspace_changes)',
      ),
    ),
    resetJournal: Effect.andThen(touch, execute('DELETE FROM workspace_changes')),
  }
}

export const workspaceWrites = (
  catalog: ThreadCatalog['Service'],
  store: ThreadStore['Service'],
  external: Database,
  next: () => number,
) => {
  const { onThread, ...threads } = threadWrites(catalog, store, external, next)

  return {
    ...threads,
    ...externalWrites(external, onThread, next),
    renameProject: Effect.flatMap(project, (path) =>
      catalog.renameProject(path, `Project ${next()}`),
    ),
    removeProject: Effect.flatMap(project, (path) => catalog.removeProject(path, next())),
    addProject: Effect.flatMap(project, catalog.addProject),
    reserveStart: Effect.gen(function* () {
      const n = next()
      const path = yield* project

      yield* catalog.addProject(path)

      const { id } = yield* catalog.starts
        .reserve({
          ...settings,
          inputId: InputId.make(`start-${n}`),
          text: `Start ${n}`,
          project: path,
          checkout: { _tag: 'Current' },
        })
        .pipe(Effect.filterOrFail((result) => result._tag === 'Start'))

      external.run('UPDATE thread_starts SET id = ? WHERE id = ?', [`start-${n}`, id])
    }),
    failStart: onThread(
      (id) => catalog.starts.settle(id, 'Unavailable'),
      'SELECT id FROM thread_starts ORDER BY id',
    ),
    settleStart: onThread(
      (id) => catalog.starts.settle(id, null),
      'SELECT id FROM thread_starts WHERE id IN (SELECT id FROM threads) ORDER BY id',
    ),
  }
}
