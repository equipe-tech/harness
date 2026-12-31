import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { ModelProvider } from '@harness/agent-loop/model-provider'
import { residentDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ToolCallId } from '@harness/contracts/ids'
import { privateMemory } from '@harness/contracts/memory'
import type { QuestionAnswer, QuestionDecision } from '@harness/contracts/question'
import type { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Fiber, Layer, Option, Stream } from 'effect'

import {
  responseEnded,
  scriptedProvider,
  stop,
  stubModel,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { run, serve, threadProject } from './scenario.test-utils.ts'
import { makeWorkspaceDecisions } from './workspace-decisions.ts'

const units = { question: 'Project units?', decision: true }
const format = { question: 'Export format?', decision: true }
const observer = { enabled: true, model: 'stub', thinking: 'low' }

const ask =
  (key: string, ...questions: ReadonlyArray<typeof units & { replaces?: number }>) =>
  () =>
    Stream.make(toolCall('ask', key, { questions }), responseEnded('ToolUse'))

const prepare = Effect.fnUntraced(function* (
  scenario: Effect.Success<typeof threadProject>,
  scripts: Parameters<typeof scriptedProvider>[0],
) {
  const { database, cwd: project, id, directory } = scenario
  const catalog = yield* Layer.build(threadCatalogLayer(database, 'Resident'))
  const { decisions, memory } = Context.get(catalog, ThreadCatalog)
  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
  const main = scriptedProvider(scripts, [{ ...stubModel, contextWindow: 64_000 }])
  const provider = yield* ModelProvider.pipe(Effect.provide(main.layer))
  const { service, observe } = yield* makeWorkspaceDecisions(decisions, provider, undefined)
  const scope = { project, thread: id }

  const execution = yield* serve(database, main, directory, Layer.succeedContext(catalog), observe)

  const inbox = yield* execution.changes.subscribe(id)

  const idle = Effect.gen(function* () {
    while (execution.agentBusy(id)) {
      yield* inbox.take
    }
  })

  const submit = (request: SubmitThreadInput) =>
    execution.submit(request).pipe(Effect.ensuring(idle))

  yield* service.configure({ version: 'initial', observer })

  yield* submit({ id, inputId: InputId.make('initial'), text: 'Choose our conventions.' })

  const view = service.get(scope)
  const { version } = yield* view

  const confirm = (choice: string, replaces: number | null = null): QuestionDecision => ({
    project,
    version,
    choice,
    replaces,
  })

  const request = (
    answers: ReadonlyArray<QuestionAnswer>,
    text: string,
    key = 'ask',
  ): SubmitThreadInput => ({
    id,
    inputId: InputId.make(key),
    text,
    answer: { toolCallId: ToolCallId.make(key), reply: { _tag: 'Answered', answers } },
  })

  return {
    project,
    id,
    view,
    scope,
    service,
    submit,
    confirm,
    request,
    memory,
    history: store.read(id),
    main,
  }
})

const answer = 'Project units?\nOwn answer: "Metric"'
const both = answer + '\n\nExport format?\nOwn answer: "CSV"'
const metric = { choices: [], text: 'Metric' }
const csv = { choices: [], text: 'CSV' }

test('confirms one answer once, updates a live project view and keeps the replacement linked to its receipt', () =>
  run(
    Effect.gen(function* () {
      const scenario = yield* threadProject

      yield* Effect.gen(function* () {
        const fixture = yield* prepare(scenario, [
          ask('ask', units, format),
          ask('next', { ...units, replaces: 1 }),
          stop,
        ])

        const { service, scope, submit, request, confirm, view, history, id, main } = fixture
        const mounted = yield* Deferred.make<void>()

        const changed = yield* service.watch(scope).pipe(
          Stream.tap(() => Deferred.succeed(mounted, undefined)),
          Stream.filter((state) => state.decisions.length > 0),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
          Effect.forkChild,
        )

        yield* Deferred.await(mounted)

        const first = request(
          [{ ...metric, saveDecision: confirm('Project units? Metric') }, csv],
          both,
        )

        expect(yield* submit(first)).toBe(InputId.make('ask'))

        const current = yield* view

        expect(current.decisions).toMatchObject([
          {
            number: 1,
            choice: 'Project units? Metric',
            retired: false,
            replaces: null,
            source: { thread: id, sequence: 6, revision: 0 },
          },
        ])

        expect((yield* Fiber.join(changed)).decisions).toEqual(current.decisions)

        expect(main.requestAt(1).messages).toContainEqual({
          _tag: 'ToolResult',
          toolCallId: ToolCallId.make('ask'),
          outcome: { _tag: 'Completed', content: both },
        })

        expect(yield* submit(first)).toBe(InputId.make('ask'))

        expect(yield* submit(request([metric, csv], both)).pipe(Effect.flip)).toMatchObject({
          reason: 'InvalidInput',
        })

        expect(
          yield* submit({ ...first, inputId: InputId.make('other') }).pipe(Effect.flip),
        ).toMatchObject({ reason: 'InvalidInput' })

        const replacement = { ...confirm('Project units? Imperial', 1), version: current.version }

        yield* submit(
          request(
            [{ choices: [], text: 'Imperial', saveDecision: replacement }],
            'Project units?\nOwn answer: "Imperial"',
            'next',
          ),
        )

        const saved = (yield* view).decisions

        expect(saved).toMatchObject([
          {
            number: 2,
            choice: 'Project units? Imperial',
            replaces: 1,
            retired: false,
            source: { thread: id, sequence: 11, revision: 0 },
          },
          { number: 1, retired: true },
        ])

        expect(
          (yield* history).flatMap((e) => (e._tag === 'QuestionAnswered' ? [e.sequence] : [])),
        ).toEqual([6, 11])
      }).pipe(Effect.provide(residentDatabaseWorkers(scenario.database)))
    }),
  ))

test('rejects stale, foreign and forged confirmations without consuming the question, and permits an answer without saving', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* prepare(yield* threadProject, [ask('ask', units), stop])
      const { submit, request, confirm, memory, project, view, history } = fixture
      const previous = yield* history
      const valid = confirm('Project units? Metric')

      const send = (saveDecision: QuestionDecision) =>
        submit(request([{ ...metric, saveDecision }], answer)).pipe(Effect.flip)

      expect(yield* send({ ...valid, choice: 'Use Metric every time.' })).toMatchObject({
        reason: 'InvalidInput',
      })

      expect(yield* send({ ...valid, project: '/elsewhere' })).toMatchObject({
        reason: 'InvalidInput',
      })

      expect(yield* send({ ...valid, version: 'old' })).toMatchObject({ reason: 'Busy' })

      yield* memory.update({
        project,
        version: 'initial',
        change: { _tag: 'Configure', policy: { ...privateMemory, enabled: false } },
      })

      expect(yield* send({ ...valid, version: (yield* view).version })).toMatchObject({
        reason: 'InvalidInput',
      })

      expect(yield* history).toEqual(previous)
      expect(yield* submit(request([metric], answer))).toBe(InputId.make('ask'))
      expect((yield* view).decisions).toEqual([])
    }),
  ))

test('rejects a confirmation after the workspace observer is turned off while its question waits', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* prepare(yield* threadProject, [ask('ask', units), stop])
      const { submit, request, confirm, service, view, history } = fixture
      const previous = yield* history
      const { version } = yield* service.settings
      const off = { version, observer: { ...observer, enabled: false } }
      const disabled = yield* service.configure(off)
      const current = yield* view

      expect(current).toMatchObject({ permitted: true, observer: { enabled: false } })

      const saveDecision = { ...confirm('Project units? Metric'), version: current.version }

      expect(
        yield* submit(request([{ ...metric, saveDecision }], answer)).pipe(Effect.flip),
      ).toMatchObject({ reason: 'InvalidInput' })

      expect(yield* history).toEqual(previous)

      yield* service.configure({ version: disabled.version, observer })

      expect((yield* view).decisions).toEqual([])
    }),
  ))

test('rolls back both decisions and the receipt on a missing replacement or a failed event write', () =>
  run(
    Effect.gen(function* () {
      const scenario = yield* threadProject

      const { submit, request, confirm, view, history } = yield* prepare(scenario, [
        ask('ask', units, { ...format, replaces: 1 }),
        stop,
      ])

      const previous = yield* history
      const initial = yield* view
      const save = { ...metric, saveDecision: confirm('Project units? Metric') }
      const replace = { ...csv, saveDecision: confirm('Export format? CSV', 1) }

      expect(yield* submit(request([save, replace], both)).pipe(Effect.flip)).toMatchObject({
        reason: 'Busy',
      })

      expect(yield* view).toEqual(initial)
      expect(yield* history).toEqual(previous)

      using db = new Database(scenario.database)

      db.exec(`CREATE TRIGGER fail_result BEFORE INSERT ON thread_events
      WHEN json_extract(NEW.payload, '$._tag') = 'ToolCallFinished'
      BEGIN SELECT RAISE(ABORT, 'disk failure'); END`)

      const retry = request([save, csv], both)

      expect(yield* submit(retry).pipe(Effect.flip)).toMatchObject({ reason: 'Unavailable' })
      expect(yield* view).toEqual(initial)
      expect(yield* history).toEqual(previous)

      db.exec('DROP TRIGGER fail_result')

      yield* submit(retry)

      expect((yield* view).decisions).toMatchObject([
        { number: 1, choice: 'Project units? Metric' },
      ])
    }),
  ))

test('accepts the text of a decision that a later answer of the same form replaces', () =>
  run(
    Effect.gen(function* () {
      const { submit, request, confirm, view, history } = yield* prepare(yield* threadProject, [
        ask('ask', units),
        ask('next', units, { ...units, replaces: 1 }),
        stop,
      ])

      yield* submit(
        request([{ ...metric, saveDecision: confirm('Project units? Metric') }], answer),
      )

      const { version } = yield* view
      const previous = yield* history
      const kept = { ...confirm('Project units? Metric'), version }
      const unchanged = { ...kept, replaces: 1 }

      expect(
        yield* submit(
          request(
            [
              { ...metric, saveDecision: kept },
              { ...metric, saveDecision: unchanged },
            ],
            answer + '\n\n' + answer,
            'next',
          ),
        ).pipe(Effect.flip),
      ).toMatchObject({ reason: 'InvalidInput' })

      expect(yield* history).toEqual(previous)

      const imperial = { ...confirm('Project units? Imperial', 1), version }

      yield* submit(
        request(
          [
            { ...metric, saveDecision: kept },
            { choices: [], text: 'Imperial', saveDecision: imperial },
          ],
          answer + '\n\nProject units?\nOwn answer: "Imperial"',
          'next',
        ),
      )

      expect((yield* view).decisions).toMatchObject([
        { number: 3, choice: 'Project units? Imperial', replaces: 1, retired: false },
        { number: 2, choice: 'Project units? Metric', replaces: null, retired: false },
        { number: 1, choice: 'Project units? Metric', retired: true },
      ])
    }),
  ))

test('rejects a duplicate in the same form and assigns one source to two distinct choices', () =>
  run(
    Effect.gen(function* () {
      const { submit, request, confirm, view, history, id } = yield* prepare(yield* threadProject, [
        ask('ask', units, units),
        stop,
      ])

      const previous = yield* history
      const save = { ...metric, saveDecision: confirm('Project units? Metric') }
      const duplicate = request([save, save], answer + '\n\n' + answer)

      expect(yield* submit(duplicate).pipe(Effect.flip)).toMatchObject({ reason: 'InvalidInput' })
      expect(yield* history).toEqual(previous)
      expect((yield* view).decisions).toEqual([])

      const second = {
        choices: [],
        text: 'Use metres in reports.',
        saveDecision: confirm('Project units? Use metres in reports.'),
      }

      yield* submit(
        request(
          [save, second],
          answer + '\n\nProject units?\nOwn answer: "Use metres in reports."',
        ),
      )

      const source = { thread: id, sequence: 6, revision: 0 }

      expect((yield* view).decisions).toMatchObject([
        { number: 2, choice: 'Project units? Use metres in reports.', source },
        { number: 1, choice: 'Project units? Metric', source },
      ])
    }),
  ))
