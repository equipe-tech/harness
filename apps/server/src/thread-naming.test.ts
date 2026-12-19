import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ModelProvider, modelRouterLayer, ProviderError } from '@harness/agent-loop/model-provider'
import { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { observeRun, RunObserver } from '@harness/thread-runtime/run-observation'
import {
  harnessRuntimeLayer,
  ThreadCatalog,
  threadCatalogLayer,
  workToolServices,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Layer, Option, Queue, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import {
  request,
  stubLayer,
} from '../../../packages/provider-claude/src/provider-claude.fixture.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { threadExecutionLayer, ThreadExecution } from './thread-execution.ts'
import { automaticThreadTitle, makeTitleObserver } from './thread-naming.ts'
import type { ProjectNameSuggestion } from './thread-naming.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

const answer = () => Stream.make(assistantText('Done.'), responseEnded())

test.each([
  { rename: false, first: true, title: 'Account recovery' },
  { rename: true, first: false, title: 'My recovery thread' },
])(
  'names only the first handoff using its quota-selected account (manual rename: $rename)',
  async ({ rename, first: expectedFirst, title: expectedTitle }) => {
    const result = await run(
      Effect.gen(function* () {
        const { id, database, directory } = yield* threadProject
        const catalog = yield* Layer.build(threadCatalogLayer(database))
        const threads = Context.get(catalog, ThreadCatalog)
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const finished = yield* Queue.unbounded<boolean>()
        const prompts: Array<Pick<Parameters<ProjectNameSuggestion>[1], 'text' | 'account'>> = []

        yield* QuotaLedger.use((ledger) =>
          ledger.observe({
            provider: 'Codex',
            account: 'default',
            usedPercent: 100,
            window: 300,
            observedAt: 1,
            resetsAt: Number.MAX_SAFE_INTEGER,
          }),
        ).pipe(Effect.provide(QuotaLedger.sqlite(database)))

        const title = automaticThreadTitle(threads.organization, (_project, { text, account }) => {
          prompts.push({ text, account })

          if (prompts.length > 1) {
            return Effect.succeed('Unexpected second suggestion')
          }

          return Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as('Account recovery'),
          )
        })

        const provider = scriptedProvider([answer, answer])

        const service = yield* Effect.provide(ModelProvider, provider.layer)

        const connected = Layer.succeed(ModelProvider, {
          ...service,
          accounts: () =>
            Effect.succeed([
              { provider: 'Codex', id: 'default', label: 'Default' },
              { provider: 'Codex', id: 'work', label: 'Work' },
            ]),
        })

        const execution = Context.get(
          yield* Layer.build(
            threadExecutionLayer(
              database,
              () => connected,
              Layer.succeedContext(catalog),
              directory,
              (handoff) => title(handoff).pipe(Effect.tap((saved) => Queue.offer(finished, saved))),
            ).pipe(Layer.provide(BunServices.layer)),
          ),
          ThreadExecution,
        )

        const submit = (text: string, key: string) =>
          execution.submit({ id, text, inputId: InputId.make(key) })

        const follow = execution.follow({ id, after: 0, resume: false }).pipe(Stream.runCollect)

        yield* submit('Fix the recovery form.', 'first')

        yield* Deferred.await(entered)

        yield* follow

        yield* submit('Review accessibility.', 'second')

        yield* follow

        const second = yield* Queue.take(finished)

        if (rename) {
          yield* threads.organization.rename(id, 'My recovery thread')
        }

        yield* Deferred.succeed(release, undefined)

        const first = yield* Queue.take(finished)

        const detail = yield* WorkspaceReader.use((reader) => reader.GetThread({ id })).pipe(
          Effect.provide(localWorkspace(database)),
        )

        return {
          prompts,
          conversationAccount: provider.requestAt(0).account,
          first,
          second,
          title: detail.title,
        }
      }),
    )

    expect(result).toEqual({
      prompts: [{ text: 'Fix the recovery form.', account: 'work' }],
      conversationAccount: Option.some('work'),
      first: expectedFirst,
      second: false,
      title: expectedTitle,
    })
  },
)

test('skips a failed sign-in handoff and preserves the first reply without a bound account', () =>
  run(
    Effect.gen(function* () {
      const { database } = yield* threadProject
      const handoffs: Array<{ sequence: number; account: string | null }> = []
      const failed = new ProviderError({ reason: 'ProviderUnavailable', message: 'No sign-in' })
      const provider = scriptedProvider([() => Stream.fail(failed), answer])
      const service = yield* Effect.provide(ModelProvider, provider.layer)

      const observed = observeRun.pipe(
        Layer.provide([
          ThreadStore.sqlite(database),
          Layer.succeed(ModelProvider, { ...service, bindAtLaunch: () => Effect.succeed(true) }),
          Layer.succeed(RunObserver, (output) => {
            if (output._tag === 'InputHandoff') {
              handoffs.push({ sequence: output.sequence, account: output.account })
            }
          }),
        ]),
      )

      const { stream } = Context.get(yield* Layer.build(observed), ModelProvider)

      const start = (sequence: number) =>
        Stream.runCollect(stream(request([], { model: 'stub', firstAcceptedSequence: sequence })))

      expect(yield* Effect.flip(start(1))).toEqual(failed)
      expect(yield* start(2)).toEqual([assistantText('Done.'), responseEnded()])
      expect(handoffs).toEqual([{ sequence: 2, account: null }])
    }),
  ))

test('checks a lone CLI account once and honors a new managed default before the next handoff', () =>
  run(
    Effect.gen(function* () {
      const { id, database, cwd, fs } = yield* threadProject
      const root = join(cwd, 'accounts')
      const steps: Array<string> = []

      const platform = Layer.effect(
        ChildProcessSpawner.ChildProcessSpawner,
        Effect.map(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
          ChildProcessSpawner.make((command) => {
            if (ChildProcess.isStandardCommand(command)) {
              if (command.args.includes('status')) {
                steps.push('sign-in')
              } else if (command.args.includes('stream-json')) {
                steps.push('launch')
              }
            }

            return spawner.spawn(command)
          }),
        ),
      ).pipe(Layer.provideMerge(BunServices.layer))

      const claude = stubLayer(
        {
          cwd,
          accountsDirectory: root,
          env: { CLAUDE_CONFIG_DIR: undefined, STUB_DEFAULT_EMAIL: 'first@example.com' },
        },
        platform,
      )

      const observe: RunObserver['Service'] = (output) => {
        if (output._tag === 'EventAppended' && output.event._tag === 'ProviderAccountBound') {
          steps.push('bound ' + output.event.account)
        }

        if (output._tag === 'InputHandoff') {
          steps.push('handoff ' + output.account)
        }
      }

      const runtime = harnessRuntimeLayer(database, cwd, {
        model: 'claude-sonnet-5-5',
        thinking: 'low',
        speed: 'standard',
        systemPrompt: 'Test',
      }).pipe(
        Layer.provide([
          modelRouterLayer([claude]),
          workToolServices(database),
          Layer.succeed(RunObserver, observe),
        ]),
      )

      yield* AgentLoop.use((loop) =>
        Effect.gen(function* () {
          yield* loop.submit(id, 'hi', 'Interrupt')

          yield* loop.run(id)

          yield* fs.makeDirectory(join(root, 'second'), { recursive: true })

          yield* fs.writeFileString(join(root, 'second', 'stub-email'), 'second@example.com')

          yield* fs.writeFileString(join(root, '.default'), '11829fd4ed0f5af8f61196d9b5eecec9')

          yield* loop.submit(id, 'again', 'Interrupt')

          yield* loop.run(id)
        }),
      ).pipe(Effect.provide(runtime))

      expect(steps).toEqual([
        'sign-in',
        'bound bc1551d5f280886d2c32b6a466e71146',
        'handoff bc1551d5f280886d2c32b6a466e71146',
        'launch',
        'sign-in',
        'sign-in',
        'bound 11829fd4ed0f5af8f61196d9b5eecec9',
        'handoff 11829fd4ed0f5af8f61196d9b5eecec9',
        'sign-in',
        'launch',
      ])
    }),
  ))

test('does not request a title when cancellation claims a queued input before model handoff', async () => {
  const next = ThreadId.make('sent-to-model')

  const result = await run(
    Effect.gen(function* () {
      const { id, database, cwd } = yield* threadProject
      const titles = yield* Queue.unbounded<ThreadId>()
      const provider = scriptedProvider([answer])

      const observe = yield* makeTitleObserver(makeThreadChanges(), ({ threadId }) =>
        Queue.offer(titles, threadId),
      )

      const runtime = harnessRuntimeLayer(database, cwd, {
        model: 'stub',
        thinking: 'low',
        speed: 'standard',
        systemPrompt: 'Test',
      }).pipe(
        Layer.provide([
          provider.layer,
          workToolServices(database),
          Layer.succeed(RunObserver, observe),
        ]),
      )

      yield* AgentLoop.use((loop) =>
        Effect.gen(function* () {
          const input = yield* loop.submit(id, 'Do not send', 'Interrupt')

          yield* loop.cancelInput(id, input)

          yield* loop.submit(next, 'Send this', 'Interrupt')

          yield* loop.run(next)
        }),
      ).pipe(Effect.provide(runtime))

      const detail = yield* WorkspaceReader.use((reader) => reader.GetThread({ id })).pipe(
        Effect.provide(localWorkspace(database)),
      )

      return {
        suggested: yield* Queue.take(titles),
        displayed: detail.title,
        requests: provider.requests.map(({ threadId }) => threadId),
      }
    }),
  )

  expect(result).toEqual({ suggested: next, displayed: 'Do not send', requests: [next] })
})
