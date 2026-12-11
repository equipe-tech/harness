import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { InputId } from '@harness/contracts/ids'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Layer, Queue, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { threadExecutionLayer, ThreadExecution } from './thread-execution.ts'
import { automaticThreadTitle } from './thread-naming.ts'
import type { ProjectNameSuggestion } from './thread-naming.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

const answer = () => Stream.make(assistantText('Done.'), responseEnded())

test.each([
  { rename: false, first: true, title: 'Account recovery' },
  { rename: true, first: false, title: 'My recovery thread' },
])(
  'runs while naming only the first accepted input (manual rename: $rename)',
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

        yield* threads.updateSettings(id, {
          model: 'stub',
          thinking: 'low',
          speed: 'standard',
          account: 'selected-account',
        })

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

        const execution = Context.get(
          yield* Layer.build(
            threadExecutionLayer(
              database,
              () => provider.layer,
              Layer.succeedContext(catalog),
              directory,
              (thread, accepted) =>
                title(thread, accepted).pipe(Effect.tap((saved) => Queue.offer(finished, saved))),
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

        return { prompts, first, second, title: detail.title }
      }),
    )

    expect(result).toEqual({
      prompts: [{ text: 'Fix the recovery form.', account: 'selected-account' }],
      first: expectedFirst,
      second: false,
      title: expectedTitle,
    })
  },
)
