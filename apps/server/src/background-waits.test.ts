import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { savedWaits, savedWatches } from '@harness/agent-loop/background-waits'
import type { ProviderEvent } from '@harness/agent-loop/model-provider'
import { threadDatabaseReader, threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { makeThreadLifecycle } from '@harness/thread-runtime/thread-lifecycle'
import {
  makeThreadAuthority,
  ThreadCatalog,
  threadCatalogLayer,
} from '@harness/thread-runtime/thread-runtime'
import { CommandSessions } from '@harness/tools/command-sessions'
import { Effect, Exit, Queue, Scope, Stream } from 'effect'
import { SqlClient } from 'effect/sql'

import {
  exec,
  responseEnded,
  scriptedProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { makeBackgroundCompletions } from './background-completions.ts'
import type { RemoteCommand } from './remote-commands.ts'
import {
  failure,
  pollUntil,
  reply,
  run,
  serve,
  startedInput,
  threadProject,
} from './scenario.test-utils.ts'
import { savedEvents, storedThread } from './thread-attempt.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { projectWork } from './timeline.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

type Server = Effect.Success<ReturnType<typeof serve>>

const start = (name: string, completion: string, command = 'exec tail -f /dev/null') =>
  `await tools.background_command({ action: "start", name: "${name}", command: "${command}", completion: "${completion}" })`

const startJobs =
  (...jobs: ReadonlyArray<string>) =>
  () =>
    Stream.make<ReadonlyArray<ProviderEvent>>(
      exec('start', jobs.join('\n')),
      responseEnded('ToolUse'),
    )

const read = (database: string, id: ThreadId, { authority }: Server) =>
  Effect.gen(function* () {
    const reader = yield* WorkspaceReader
    const { threads } = yield* reader.readWorkspace()

    return {
      summary: threads.find((thread) => thread.id === id),
      detail: yield* reader.GetThread({ id }),
    }
  }).pipe(Effect.provide(localWorkspace(database, authority)))

const tagged = <Tag extends ThreadEvent['_tag']>(events: ReadonlyArray<ThreadEvent>, tag: Tag) =>
  events.filter((event): event is Extract<ThreadEvent, { _tag: Tag }> => event._tag === tag)

const runsEnded = (database: string, id: ThreadId, count: number) =>
  pollUntil(savedEvents(database, id), (events) => tagged(events, 'RunEnded').length === count)

const serveUntilStopped = (database: string, provider: ReturnType<typeof scriptedProvider>) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make()
    const execution = yield* serve(database, provider).pipe(Scope.provide(scope))

    return { execution, stop: Scope.close(scope, Exit.void) }
  })

const savedRows = (database: string, id: ThreadId) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => savedWaits(sql).read(id)).pipe(
    Effect.provide(threadDatabaseReader(database)),
  )

const append = (database: string, id: ThreadId, events: ReadonlyArray<ThreadEventData>) =>
  Effect.flatMap(ThreadStore, (store) => store.appendBatch(id, events)).pipe(
    Effect.provide(ThreadStore.sqlite(database)),
  )

const watches = <A, E>(
  database: string,
  use: (saved: ReturnType<typeof savedWatches>) => Effect.Effect<A, E>,
) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => use(savedWatches(sql))).pipe(
    Effect.provide(threadDatabaseWriter(database)),
  )

const met = { result: 'met', output: 'saved version 7', exitCode: 0, finishedAt: 2 } as const

const saveWatch = (database: string, threadId: ThreadId, command: string) => {
  const id = 900_100

  return watches(database, (saved) =>
    saved.save({
      threadId,
      id,
      runId: origin,
      name: 'Release',
      watch: {
        target: { kind: 'check', command, interval: 60 },
        startedAt: 1,
        deadline: 4_000_000_000_000,
      },
    }),
  ).pipe(Effect.as(id))
}

const deploy = 900_001
const origin = RunId.make('origin')

const opened = (
  sessionId: number,
  name: string,
  completion: 'resume' | 'notify' | 'silent',
): ThreadEventData => ({
  _tag: 'CommandSessionOpened',
  runId: origin,
  sessionId,
  background: {
    id: sessionId,
    name,
    command: 'true',
    completion,
    status: 'running',
    startedAt: 1,
    lastLine: '',
  },
})

const waitedDeploy: ReadonlyArray<ThreadEventData> = [
  ...startedInput(InputId.make('first'), origin),
  opened(deploy, 'Deploy', 'resume'),
  { _tag: 'RunEnded', runId: origin },
]

const notes = (provider: ReturnType<typeof scriptedProvider>, request: number) =>
  provider
    .requestAt(request)
    .messages.flatMap((message) => (message._tag === 'RunNote' ? [message.text] : []))

test('a thread works while a resume command runs and settles when the user stops it', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      const provider = scriptedProvider([
        startJobs(start('Deploy', 'resume'), start('Server', 'notify')),
        reply('Started.'),
      ])

      const server = yield* serve(database, provider)

      yield* server.submit({ id, inputId: InputId.make('start'), text: 'Deploy.' })

      yield* runsEnded(database, id, 1)

      const waiting = yield* read(database, id, server)

      for (const view of [waiting.summary, waiting.detail]) {
        expect(view).toMatchObject({ status: 'Running', waitingFor: ['Deploy'], alert: null })
      }

      expect(waiting.detail).not.toHaveProperty('runId')

      const complete = makeThreadLifecycle(database, server.authority).change(
        {
          id,
          sequence: waiting.detail.sequence,
          revision: null,
          change: { _tag: 'Complete' },
        },
        { reason: 'Inactivity' },
      )

      yield* Effect.flatMap(ThreadCatalog, (catalog) =>
        catalog.markRead(id, waiting.detail.sequence),
      ).pipe(Effect.provide(threadCatalogLayer(database)))

      expect(failure(yield* Effect.result(complete))).toMatchObject({ reason: 'OpenRun' })

      const job = server.background?.list(id).find(({ name }) => name === 'Deploy')

      server.background?.stop(id, job?.id ?? 0)

      const { detail } = yield* pollUntil(
        read(database, id, server),
        (views) => views.detail.status !== 'Running',
      )

      expect(detail).toMatchObject({ status: 'Idle', alert: { kind: 'Done' } })
      expect(detail).not.toHaveProperty('waitingFor')
      expect(provider.requests).toHaveLength(2)
    }),
  ))

test('continues the agent once after a restart loses the command it waited for', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      const provider = scriptedProvider([
        startJobs(
          start('Deploy', 'resume'),
          start('Preview server', 'notify'),
          start('Asset watcher', 'silent'),
        ),
        reply('Started.'),
        reply('Checked the deploy.'),
      ])

      const first = yield* serveUntilStopped(database, provider)

      yield* first.execution.submit({ id, inputId: InputId.make('start'), text: 'Deploy.' })

      yield* runsEnded(database, id, 1)

      yield* first.stop

      const second = yield* serveUntilStopped(database, provider)
      const events = yield* runsEnded(database, id, 2)
      const text = notes(provider, 2).join('\n')

      expect(text).toContain('lost background command "Deploy"')
      expect(text).toContain('lost background command "Preview server"')
      expect(text).not.toContain('Asset watcher')

      expect(
        projectWork(events).timeline.filter((entry) => entry._tag === 'BackgroundFinished'),
      ).toMatchObject([
        { name: 'Deploy', lost: true },
        { name: 'Preview server', lost: true },
      ])

      yield* second.stop

      const third = yield* serve(database, provider)
      const { summary } = yield* read(database, id, third)

      expect(summary).toMatchObject({ status: 'Done' })
      expect(yield* savedRows(database, id)).toEqual([])

      expect(tagged(yield* savedEvents(database, id), 'InputQueued')).toHaveLength(2)
      expect(provider.requests).toHaveLength(3)
    }),
  ))

test('submits a follow-up that a restart left queued instead of adding another', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const inputId = InputId.make('follow-up')

      yield* append(database, id, [
        ...waitedDeploy,
        {
          _tag: 'CommandSessionClosed',
          runId: origin,
          sessionId: deploy,
          reason: 'Exited',
          background: { name: 'Deploy', completion: 'resume', status: 'completed', finishedAt: 2 },
        },
        {
          _tag: 'InputQueued',
          inputId,
          text: '',
          delivery: 'FollowUp',
          continuation: true,
          background: [{ id: deploy, status: 'completed' }],
          mentions: [],
          attachments: [],
        },
      ])

      const provider = scriptedProvider([reply('Deployed.')])

      yield* serve(database, provider)

      const events = yield* runsEnded(database, id, 2)

      expect(tagged(events, 'InputQueued')).toHaveLength(2)
      expect(tagged(events, 'InputAccepted').at(-1)).toMatchObject({ inputId })
      expect(provider.requests).toHaveLength(1)
    }),
  ))

test('reports the saved outcome of a command that finished before the restart', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      yield* append(database, id, [
        ...waitedDeploy.slice(0, 3),
        {
          _tag: 'CommandSessionClosed',
          runId: origin,
          sessionId: deploy,
          reason: 'Exited',
          background: {
            name: 'Deploy',
            completion: 'resume',
            status: 'error',
            finishedAt: 2,
            exitCode: 7,
          },
        },
        { _tag: 'RunEnded', runId: origin },
      ])

      const provider = scriptedProvider([reply('Saw the failure.')])

      yield* serve(database, provider)

      yield* runsEnded(database, id, 2)

      expect(notes(provider, 0).join('\n')).toContain(`#${deploy}: error (exit 7)`)
      expect(notes(provider, 0).join('\n')).not.toContain('lost')
    }),
  ))

test('continues the agent when a checkout repair closes the command it waited for', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      const provider = scriptedProvider([
        startJobs(start('Deploy', 'resume')),
        reply('Started.'),
        reply('Checked the deploy.'),
      ])

      const server = yield* serve(database, provider)

      yield* server.submit({ id, inputId: InputId.make('start'), text: 'Deploy.' })

      yield* runsEnded(database, id, 1)

      yield* server.closeCommandSessions([id])

      yield* runsEnded(database, id, 2)

      expect(notes(provider, 2).join('\n')).toContain('lost background command "Deploy"')
      expect(yield* savedRows(database, id)).toEqual([])
    }),
  ))

test('a resume command that pushes reports its end once and then continues the agent', () =>
  run(
    Effect.gen(function* () {
      const { database, id, cwd, fs } = yield* threadProject

      const provider = scriptedProvider([
        startJobs(start('Push', 'resume', 'until test -e go; do sleep 0.05; done; : git push')),
        reply('Started.'),
        reply('Pushed.'),
      ])

      const server = yield* serve(database, provider)
      const ended: Array<RemoteCommand> = []

      server.remoteCommands.subscribe((command) => ended.push(command))

      yield* server.submit({ id, inputId: InputId.make('start'), text: 'Push.' })

      yield* runsEnded(database, id, 1)

      expect((yield* read(database, id, server)).detail).toMatchObject({ waitingFor: ['Push'] })
      expect(ended).toEqual([])

      yield* fs.writeFileString(join(cwd, 'go'), '')

      yield* runsEnded(database, id, 2)

      expect(ended).toMatchObject([{ thread: id, reach: 'Checkout' }])
      expect(yield* savedRows(database, id)).toEqual([])
      expect((yield* read(database, id, server)).detail).toMatchObject({ status: 'Done' })
    }),
  ))

const later = RunId.make('later')

const ineligible = {
  cancelled: [
    ...startedInput(InputId.make('later'), later),
    { _tag: 'RunCancelled', runId: later },
  ],
  failed: [
    ...startedInput(InputId.make('later'), later),
    {
      _tag: 'RunEnded',
      runId: later,
      failure: { reason: 'ThreadStoreFailed', message: 'failed' },
    },
  ],
} satisfies Readonly<Record<string, ReadonlyArray<ThreadEventData>>>

for (const [name, events] of Object.entries(ineligible)) {
  test(`a restart does not continue a thread whose latest run is ${name}`, () =>
    run(
      Effect.gen(function* () {
        const { database, id } = yield* threadProject

        yield* append(database, id, [...waitedDeploy, ...events])

        const provider = scriptedProvider([])

        yield* serve(database, provider)

        yield* pollUntil(savedRows(database, id), (rows) => rows.length === 0)

        expect(tagged(yield* savedEvents(database, id), 'InputQueued')).toHaveLength(2)
        expect(provider.requests).toHaveLength(0)
      }),
    ))
}

test('a paused run learns about the lost command when the user continues it', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      yield* append(database, id, [
        ...waitedDeploy,
        ...startedInput(InputId.make('later'), later),
        { _tag: 'RunPaused', runId: later, reason: 'ThreadStoreFailed', message: 'paused' },
      ])

      const provider = scriptedProvider([reply('Checked.')])
      const server = yield* serve(database, provider)

      expect((yield* read(database, id, server)).summary).toMatchObject({ status: 'Failed' })

      yield* server.submit({ id, inputId: InputId.make('continue'), text: 'Continue.' })

      const events = yield* runsEnded(database, id, 2)

      expect(notes(provider, 0).join('\n')).toContain('lost background command "Deploy"')
      expect(tagged(events, 'InputQueued').filter(({ background }) => background)).toEqual([])
      expect(yield* savedRows(database, id)).toEqual([])
      expect(provider.requests).toHaveLength(1)
    }),
  ))

test('withdraws a follow-up that cannot start because the checkout is gone', () =>
  run(
    Effect.gen(function* () {
      const { database, id, cwd, fs } = yield* threadProject

      yield* append(database, id, waitedDeploy)

      yield* fs.remove(cwd, { recursive: true })

      const provider = scriptedProvider([])

      yield* serve(database, provider)

      const events = yield* pollUntil(
        savedEvents(database, id),
        (saved) => tagged(saved, 'InputWithdrawn').length > 0,
      ).pipe(Effect.timeout('5 seconds'))

      expect(tagged(events, 'InputWithdrawn')).toMatchObject([
        { inputId: tagged(events, 'InputQueued').at(-1)?.inputId },
      ])

      expect(yield* savedRows(database, id)).toEqual([])
      expect(provider.requests).toHaveLength(0)
    }),
  ))

test('reading the result of a finished command ends its wait before the run ends', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      const provider = scriptedProvider([
        () =>
          Stream.make<ReadonlyArray<ProviderEvent>>(
            exec(
              'read',
              `const { id } = await tools.background_command({ action: "start", name: "Deploy", command: "true", completion: "resume" })
              let job
              do { job = await tools.background_command({ action: "output", id }) } while (job.status === "running")`,
            ),
            responseEnded('ToolUse'),
          ),
        () => Stream.never,
      ])

      const server = yield* serve(database, provider)

      yield* server.submit({ id, inputId: InputId.make('start'), text: 'Deploy.' })

      yield* pollUntil(
        Effect.sync(() => provider.requests.length),
        (count) => count === 2,
      )

      expect(yield* savedRows(database, id)).toEqual([])
    }),
  ))

test('drops the waits of a thread that an older build archived', () =>
  run(
    Effect.gen(function* () {
      const { database, id, cwd, fs } = yield* threadProject

      yield* append(database, id, waitedDeploy)

      yield* saveWatch(database, id, 'touch checked')

      using external = new Database(database)

      external.run('UPDATE threads SET archived_at = 5 WHERE id = ?', [id])

      const server = yield* serve(database, scriptedProvider([]))

      yield* pollUntil(savedRows(database, id), (rows) => rows.length === 0).pipe(
        Effect.timeout('5 seconds'),
      )

      expect(server.watches?.list(id)).toEqual([])
      expect(yield* fs.exists(join(cwd, 'checked'))).toBe(false)
    }),
  ))

test('repairing the event trigger keeps the saved waits', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      yield* append(database, id, waitedDeploy)

      using external = new Database(database)

      external.run('DROP TRIGGER background_waits_track')

      yield* append(database, id, [opened(deploy + 1, 'Smoke tests', 'resume')])

      expect(yield* savedRows(database, id)).toMatchObject([
        { name: 'Deploy' },
        { name: 'Smoke tests' },
      ])
    }),
  ))

test('delivers a watch that settles while another completion is being saved', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      yield* append(database, id, waitedDeploy)

      yield* saveWatch(database, id, 'true')

      const sessions = yield* CommandSessions
      const submitted = yield* Queue.unbounded<InputId>()
      const changes = makeThreadChanges()
      let settled = false

      using external = new Database(database)

      const completions = yield* makeBackgroundCompletions(database, sessions.background, {
        stored: (thread) => storedThread(database, thread),
        authority: yield* makeThreadAuthority,
        owned: () => false,
        submit: ({ inputId }) => {
          const runId = RunId.make(inputId)

          return append(database, id, [
            { _tag: 'InputAccepted', inputId, runId },
            { _tag: 'RunEnded', runId },
          ]).pipe(Effect.orDie, Effect.andThen(Queue.offer(submitted, inputId)))
        },
        withdraw: () => Effect.void,
        changes: {
          ...changes,
          publish: (...change) => {
            changes.publish(...change)

            if (!settled) {
              settled = true

              external.run(
                "UPDATE background_waits SET ready = 1, watch = json_set(watch, '$.outcome', json(?)) WHERE watch IS NOT NULL",
                [JSON.stringify(met)],
              )

              completions.recover(id)
            }
          },
        },
      })

      yield* Queue.take(submitted)

      const second = yield* Queue.take(submitted).pipe(Effect.timeout('5 seconds'))

      const queued = tagged(yield* savedEvents(database, id), 'InputQueued')

      expect(queued.find(({ inputId }) => inputId === second)?.background).toMatchObject([
        { name: 'Release', watch: { result: 'met' } },
      ])
    }).pipe(Effect.provide(CommandSessions.layer)),
  ))

test('continues once with a watch result that was saved before the restart', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      yield* append(database, id, startedInput(InputId.make('first'), origin))

      const watch = yield* saveWatch(database, id, 'true')

      yield* append(database, id, [{ _tag: 'RunEnded', runId: origin }])

      yield* watches(database, (saved) => saved.settle(id, watch, met))

      expect(tagged(yield* savedEvents(database, id), 'InputQueued')).toHaveLength(1)

      const provider = scriptedProvider([reply('Released.')])

      yield* serve(database, provider)

      const events = yield* runsEnded(database, id, 2)
      const [, followUp, ...others] = tagged(events, 'InputQueued')

      expect(others).toEqual([])

      expect(followUp?.background).toEqual([
        {
          id: watch,
          name: 'Release',
          status: 'completed',
          exitCode: 0,
          watch: { result: 'met', output: 'saved version 7' },
        },
      ])

      expect(tagged(events, 'CommandSessionClosed')).toMatchObject([
        { sessionId: watch, background: { name: 'Release', status: 'completed', exitCode: 0 } },
      ])

      expect(
        tagged(events, 'InputAccepted').filter(({ inputId }) => inputId === followUp?.inputId),
      ).toHaveLength(1)

      expect(yield* savedRows(database, id)).toEqual([])
      expect(provider.requests).toHaveLength(1)
    }),
  ))

test('archiving a waiting thread cancels its wait for good', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      yield* append(database, id, waitedDeploy)

      const catalog = Effect.provide(threadCatalogLayer(database))

      yield* Effect.flatMap(ThreadCatalog, ({ archives }) =>
        Effect.andThen(archives.archive(id, 5), archives.unarchive(id)),
      ).pipe(catalog)

      expect(yield* savedRows(database, id)).toEqual([])

      const server = yield* serve(database, scriptedProvider([]))

      expect((yield* read(database, id, server)).summary).toMatchObject({ status: 'Done' })
    }),
  ))
