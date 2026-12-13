import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect, Option, Stream } from 'effect'

import {
  assistantText,
  exec,
  hold,
  responseEnded,
  scriptedProvider,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import {
  backgroundWatch,
  deleteBackgroundCommand,
  stopBackgroundCommands,
} from './background-watch.ts'
import { pollUntil, run, serve, threadProject } from './scenario.test-utils.ts'
import { savedEvents } from './thread-attempt.ts'
import { projectWork } from './timeline.ts'

test('a completed command cannot undo cancellation of the run that started it', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const entered = yield* Deferred.make<void>()

      const provider = scriptedProvider([
        () =>
          Stream.make(
            exec(
              'cancelled',
              'await tools.background_command({action:"start",command:"true",completion:"resume"})',
            ),
            responseEnded('ToolUse'),
          ),
        () => hold(entered),
      ])

      const execution = yield* serve(database, provider)
      const events = savedEvents(database, id)

      yield* execution.submit({ id, inputId: InputId.make('cancel'), text: 'Start work.' })

      yield* Deferred.await(entered)

      const started = (yield* events).find((event) => event._tag === 'CommandSessionOpened')

      if (!started) {
        throw new Error('Missing command opening')
      }

      yield* execution.cancel(id, started.runId)

      const saved = yield* pollUntil(events, (history) =>
        history.some((event) => event._tag === 'CommandSessionClosed'),
      )

      expect(saved.filter((event) => event._tag === 'RunCancelled')).toHaveLength(1)
      expect(saved.filter((event) => event._tag === 'InputQueued')).toHaveLength(1)
    }),
  ))

test('never answers a pending question or wakes the agent again after it collects the result', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const release = yield* Deferred.make<void>()

      const provider = scriptedProvider([
        () =>
          Stream.make(
            exec(
              'two-jobs',
              `
              await tools.background_command({action:"start",command:"printf ready",completion:"resume"})
              await tools.background_command({action:"start",command:"true"})
            `,
            ),
            responseEnded('ToolUse'),
          ),
        () =>
          Stream.fromEffect(Deferred.await(release)).pipe(
            Stream.drain,
            Stream.concat(
              Stream.make(
                toolCall('ask', 'choice', { questions: [{ question: 'Which color?' }] }),
                responseEnded('ToolUse'),
              ),
            ),
          ),
        () =>
          Stream.make(
            exec(
              'read-result',
              `
              const job = (await tools.background_command({action:"list"})).find(job => job.completion === "resume")
              text((await tools.background_command({action:"output",id:job.id})).output)
            `,
            ),
            responseEnded('ToolUse'),
          ),
        () => Stream.make(assistantText('Checked.'), responseEnded()),
      ])

      const execution = yield* serve(database, provider)
      const events = savedEvents(database, id)

      yield* execution.submit({ id, inputId: InputId.make('ask'), text: 'Start and ask.' })

      yield* backgroundWatch(execution.background)
        .WatchBackgroundCommands({ id })
        .pipe(
          Stream.filter((items) => items.filter((job) => job.status === 'completed').length === 2),
          Stream.runHead,
        )

      yield* Deferred.succeed(release, undefined)

      const waiting = yield* pollUntil(events, (history) =>
        history.some(
          (event) =>
            event._tag === 'CommandSessionClosed' && event.background?.completion === 'notify',
        ),
      )

      expect(waiting.filter((event) => event._tag === 'InputQueued')).toHaveLength(1)
      expect(waiting.filter((event) => event._tag === 'QuestionAsked')).toHaveLength(1)

      expect(waiting.filter((event) => event._tag === 'CommandSessionClosed')).toContainEqual(
        expect.objectContaining({
          reason: 'Exited',
          background: expect.objectContaining({
            completion: 'resume',
            status: 'completed',
            exitCode: 0,
          }),
        }),
      )

      yield* execution.submit({ id, inputId: InputId.make('answer'), text: 'Blue' })

      const saved = yield* pollUntil(
        events,
        (history) =>
          history.some((event) => event._tag === 'RunEnded') &&
          !execution.background?.exits.has(id),
      )

      expect(saved.filter((event) => event._tag === 'CommandSessionClosed')).toHaveLength(2)

      expect(saved.filter((event) => event._tag === 'InputQueued')).toHaveLength(1)

      expect(saved.filter((event) => event._tag === 'QuestionAnswered')).toMatchObject([
        { text: 'Blue' },
      ])

      expect(provider.requestAt(3).messages.at(-1)).toMatchObject({
        _tag: 'ToolResult',
        outcome: { _tag: 'Completed', content: expect.stringContaining('ready') },
      })
    }),
  ))

test('delivers a background exit once after the browser reads and dismisses the pending result', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const release = yield* Deferred.make<void>()

      const provider = scriptedProvider([
        () =>
          Stream.make(
            exec(
              'build',
              `text(await tools.background_command({
              action: "start", name: "Build", command: "printf failed; exit 7", completion: "resume"
            }))`,
            ),
            responseEnded('ToolUse'),
          ),
        () =>
          Stream.fromEffect(Deferred.await(release)).pipe(
            Stream.drain,
            Stream.concat(Stream.make(assistantText('Started.'), responseEnded())),
          ),
        () => Stream.make(assistantText('Received build failure.'), responseEnded()),
      ])

      const execution = yield* serve(database, provider)
      const watch = backgroundWatch(execution.background)

      yield* execution.submit({ id, inputId: InputId.make('start'), text: 'Build.' })

      const command = yield* watch.WatchBackgroundCommands({ id }).pipe(
        Stream.flatMap(Stream.fromIterable),
        Stream.filter((item) => item.status === 'error'),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      )

      expect(command).toMatchObject({ name: 'Build', exitCode: 7 })
      expect(command).not.toHaveProperty('command')
      expect(command).not.toHaveProperty('lastLine')

      const log = yield* watch
        .WatchBackgroundLog({ id, commandId: command.id })
        .pipe(Stream.runHead)

      expect(Option.getOrThrow(log)).toEqual({ output: 'failed', truncated: false })

      const next = yield* Stream.toPull(watch.WatchBackgroundCommands({ id }))
      const target = { id, commandId: command.id, startedAt: command.startedAt }

      expect((yield* next)[0]).toEqual([command])

      const preview = yield* Effect.flip(deleteBackgroundCommand(undefined, target))

      expect(preview.reason).toBe('ReadOnly')

      const stale = yield* Effect.flip(
        deleteBackgroundCommand(execution.background, {
          ...target,
          startedAt: target.startedAt + 1,
        }),
      )

      expect(stale.reason).toBe('NotFound')

      yield* deleteBackgroundCommand(execution.background, target)

      expect((yield* next)[0]).toEqual([])
      expect(provider.requests.length).toBeLessThan(3)

      yield* Deferred.succeed(release, undefined)

      const events = yield* pollUntil(
        savedEvents(database, id),
        (history) => history.filter((event) => event._tag === 'RunEnded').length === 2,
      )

      expect(provider.requests).toHaveLength(3)

      expect(provider.requestAt(2).messages.at(-1)).toMatchObject({
        _tag: 'RunNote',
        text: `Background work finished. Outcomes are saved, but logs can expire. To read a retained log, use background_command with action "output" and the command ID.\n#${command.id}: error (exit 7)`,
      })

      expect(events.filter((event) => event._tag === 'CommandSessionClosed')).toHaveLength(1)

      const { timeline } = projectWork(events)

      expect(timeline.filter((entry) => entry._tag === 'BackgroundFinished')).toMatchObject([
        { name: 'Build', status: 'error', exitCode: 7 },
      ])

      expect(timeline.filter((entry) => entry._tag === 'RunContinued')).toMatchObject([
        { background: true },
      ])
    }),
  ))

test('stops only the named job after its turn, without resuming for a stop, silent or notify exit', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      const provider = scriptedProvider([
        () =>
          Stream.make(
            exec(
              'start',
              `
              await tools.background_command({ action: "start", name: "Silent", command: "true", completion: "silent" })
              await tools.background_command({ action: "start", name: "Notify", command: "true" })
              await tools.background_command({ action: "start", name: "Server", command: "exec tail -f /dev/null", completion: "resume" })
            `,
            ),
            responseEnded('ToolUse'),
          ),
        () => Stream.make(assistantText('Started.'), responseEnded()),
      ])

      const execution = yield* serve(database, provider)
      const commands = execution.background

      yield* execution.submit({ id, inputId: InputId.make('servers'), text: 'Start jobs.' })

      yield* pollUntil(savedEvents(database, id), (history) =>
        history.some((event) => event._tag === 'RunEnded'),
      )

      const server = commands?.list(id).find((item) => item.name === 'Server')

      if (!server) {
        throw new Error('Missing running server')
      }

      const foreign = yield* Effect.flip(
        stopBackgroundCommands(commands, ThreadId.make('other'), [server.id]),
      )

      expect(foreign.reason).toBe('NotFound')

      const mixed = yield* Effect.flip(stopBackgroundCommands(commands, id, [server.id, 1]))

      expect(mixed.reason).toBe('NotFound')
      expect(commands?.list(id).find((item) => item.id === server.id)?.status).toBe('running')

      yield* stopBackgroundCommands(commands, id, [server.id])

      const saved = yield* pollUntil(
        savedEvents(database, id),
        (history) => history.filter((event) => event._tag === 'CommandSessionClosed').length === 3,
      )

      expect(saved.filter((event) => event._tag === 'InputQueued')).toHaveLength(1)

      const notices = projectWork(saved).timeline.filter(
        (entry) => entry._tag === 'BackgroundFinished',
      )

      expect(notices).toHaveLength(2)

      expect(notices).toContainEqual(
        expect.objectContaining({ name: 'Notify', status: 'completed' }),
      )

      expect(notices).toContainEqual(expect.objectContaining({ name: 'Server', status: 'stopped' }))
    }),
  ))
