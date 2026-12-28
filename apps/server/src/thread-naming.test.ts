import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ModelProvider, ProviderError } from '@harness/agent-loop/model-provider'
import { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ThreadId } from '@harness/contracts/ids'
import type { SubmittedMention } from '@harness/contracts/mention'
import { observeRun, RunObserver } from '@harness/thread-runtime/run-observation'
import {
  harnessRuntimeLayer,
  ThreadCatalog,
  threadCatalogLayer,
  workToolServices,
  makeThreadAuthority,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Layer, Option, Queue, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { request } from '../../../packages/provider-claude/src/provider-claude.fixture.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { threadExecutionLayer, ThreadExecution } from './thread-execution.ts'
import { automaticThreadTitle, makeTitleObserver } from './thread-naming.ts'
import type { NameSuggestion } from './thread-naming.ts'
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

        const prompts: Array<{ text: string; account: unknown; skills: ReadonlyArray<string> }> = []

        yield* Effect.promise(() =>
          Bun.write(
            join(directory, '.agents', 'skills', 'recover', 'SKILL.md'),
            '---\nname: recover\ndescription: Repair account recovery\n---\nBody',
          ),
        )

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

        const suggest: NameSuggestion = ({ text, account, skills = Effect.succeed([]) }) =>
          Effect.gen(function* () {
            const described = yield* skills

            prompts.push({
              text,
              account,
              skills: described.map(({ description }) => description),
            })

            if (prompts.length > 1) {
              return 'Unexpected second suggestion'
            }

            yield* Deferred.succeed(entered, undefined)

            yield* Deferred.await(release)

            return 'Account recovery'
          })

        const title = automaticThreadTitle(threads.organization, suggest, () =>
          Effect.succeed([
            {
              name: 'recover',
              description: 'Repair account recovery',
              source: 'Personal',
              entry: 'recover',
              modelInvocation: false,
            },
          ]),
        )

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

        const authority = yield* makeThreadAuthority

        const execution = Context.get(
          yield* Layer.build(
            threadExecutionLayer(
              database,
              authority,
              () => connected,
              Layer.succeedContext(catalog),
              directory,
              (handoff) => title(handoff).pipe(Effect.tap((saved) => Queue.offer(finished, saved))),
            ).pipe(Layer.provide(BunServices.layer)),
          ),
          ThreadExecution,
        )

        const submit = (
          text: string,
          key: string,
          mentions: ReadonlyArray<SubmittedMention> = [],
        ) => execution.submit({ id, text, mentions, inputId: InputId.make(key) })

        const follow = execution.follow({ id, after: 0, resume: false }).pipe(Stream.runCollect)

        yield* submit('/recover/', 'first', [
          { start: 0, end: 8, target: { _tag: 'Skill', name: 'recover', source: 'Personal' } },
        ])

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
          Effect.provide(localWorkspace(database, authority)),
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
      prompts: [
        {
          text: '/recover/',
          account: 'work',
          skills: ['Repair account recovery'],
        },
      ],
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
        Effect.provide(localWorkspace(database, yield* makeThreadAuthority)),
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
