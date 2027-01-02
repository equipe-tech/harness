import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { ProviderError } from '@harness/agent-loop/model-provider'
import { InputId } from '@harness/contracts/ids'
import type { ThreadOutput } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Fiber, FileSystem, Layer, Option, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
  signal,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { access, watch, workspaceClient } from './attachments.fixture.ts'
import { previewProjectFolders } from './preview-project-folders.ts'
import { resultOf, run, serve, threadProject } from './scenario.test-utils.ts'
import { serveWorkspace } from './server.ts'
import { savedEvents } from './thread-attempt.ts'
import { ThreadExecution } from './thread-execution.ts'
import { localWorkspace } from './workspace.ts'

const fixture = (provider: ReturnType<typeof scriptedProvider>) =>
  Effect.gen(function* () {
    const { id, cwd, database } = yield* threadProject
    const execution = yield* serve(database, provider)

    yield* execution.submit({ id, inputId: InputId.make('measure'), text: 'Read the docs.' })

    return { id, cwd, execution }
  })

const tags = (outputs: ReadonlyArray<ThreadOutput>) =>
  outputs.map((output) => (output._tag === 'TextDelta' ? output.text : output.event._tag))

const delegate = () =>
  Stream.make(toolCall('delegate', 'summarize', { task: 'Summarize.' }), responseEnded('ToolUse'))

test('follows a coordinator through its delegated task until its run ends', async () => {
  const provider = scriptedProvider([
    delegate,
    () => Stream.make(assistantText('A summary.'), responseEnded()),
    () => Stream.make(assistantText('Done.'), responseEnded()),
  ])

  const followed = await run(
    Effect.gen(function* () {
      const { id, execution } = yield* fixture(provider)

      return tags(yield* Stream.runCollect(execution.follow({ id, after: 0, resume: false })))
    }),
  )

  expect(followed.slice(0, 2)).toEqual(['InputQueued', 'InputAccepted'])
  expect(followed.indexOf('TaskFinished')).toBeGreaterThan(followed.indexOf('TaskDelegated'))
  expect(followed.at(-1)).toBe('RunEnded')
})

test('ends for a follower when a run without an owner is cancelled from saved history', async () => {
  const entered = Deferred.makeUnsafe<void>()

  const provider = scriptedProvider([
    delegate,
    () => Stream.fromEffect(signal(entered).pipe(Effect.andThen(Effect.never))),
  ])

  const followed = await run(
    Effect.gen(function* () {
      const { id, execution } = yield* fixture(provider)

      const following = yield* execution
        .follow({ id, after: 0, resume: false })
        .pipe(Stream.runCollect, Effect.forkChild({ startImmediately: true }))

      yield* Deferred.await(entered)

      yield* execution.cancel(id, provider.requestAt(0).runId)

      return tags(yield* Fiber.join(following))
    }),
  )

  expect(followed).toContain('TaskDelegated')
  expect(followed.at(-1)).toBe('RunCancelled')
})

test('continues a saved run for a follower that asks to resume and refuses a missing directory', async () => {
  const provider = scriptedProvider([
    () => Stream.fail(new ProviderError({ reason: 'InvalidRequest', message: 'Fixture failure.' })),
    () => Stream.make(assistantText('Recovered.'), responseEnded()),
  ])

  const result = await run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { id, cwd, execution } = yield* fixture(provider)
      const idle = yield* Stream.runCollect(execution.follow({ id, after: 0, resume: false }))
      const after = idle.length

      yield* fs.remove(cwd, { recursive: true })

      const refused = yield* Effect.flip(
        Stream.runCollect(execution.follow({ id, after, resume: true })),
      )

      yield* fs.makeDirectory(cwd)

      const resumed = yield* Stream.runCollect(execution.follow({ id, after, resume: true }))

      return { idle: tags(idle), refused: refused.reason, resumed: tags(resumed) }
    }),
  )

  expect(result.idle.at(-1)).toBe('RunPaused')
  expect(result.refused).toBe('WorkingDirectoryMissing')
  expect(result.resumed.at(-1)).toBe('RunEnded')
  expect(result.resumed).not.toContain('InputQueued')
})

test('finishes a resumed run after the follower that resumed it disconnects', async () => {
  const entered = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()

  const provider = scriptedProvider([
    () => Stream.fail(new ProviderError({ reason: 'InvalidRequest', message: 'Fixture failure.' })),
    () =>
      Stream.unwrap(
        signal(entered).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as(Stream.make(assistantText('Recovered.'), responseEnded())),
        ),
      ),
  ])

  const followed = await run(
    Effect.gen(function* () {
      const { id, execution } = yield* fixture(provider)
      const idle = yield* Stream.runCollect(execution.follow({ id, after: 0, resume: false }))
      const after = idle.length

      const first = yield* execution
        .follow({ id, after, resume: true })
        .pipe(Stream.runDrain, Effect.forkChild({ startImmediately: true }))

      yield* Deferred.await(entered)

      yield* Fiber.interrupt(first)

      const second = yield* execution
        .follow({ id, after, resume: false })
        .pipe(Stream.runCollect, Effect.forkChild({ startImmediately: true }))

      yield* Deferred.succeed(release, undefined)

      return tags(yield* Fiber.join(second))
    }),
  )

  expect(followed).toContain('ItemCompleted')
  expect(followed.at(-1)).toBe('RunEnded')
})

test('runs a cell and commits the answer after the submitting client closes and before it retries', async () => {
  const release = Deferred.makeUnsafe<void>()
  const inputId = InputId.make('offline')

  const provider = scriptedProvider([
    () =>
      Stream.unwrap(
        Deferred.await(release).pipe(
          Effect.as(
            Stream.make(
              toolCall('exec', 'read', { code: 'text(await tools.read({ path: "note.txt" }))' }),
              responseEnded('ToolUse'),
            ),
          ),
        ),
      ),
    () => Stream.make(assistantText('Read it.'), responseEnded()),
  ])

  const result = await run(
    Effect.gen(function* () {
      const { fs, id, cwd, database, directory } = yield* threadProject

      yield* fs.writeFileString(join(cwd, 'note.txt'), 'Available offline.')

      const execution = yield* serve(database, provider, directory)

      const { url } = yield* serveWorkspace({
        port: 0,
        token: access,
        workspace: localWorkspace(database, execution.authority),
        folders: previewProjectFolders,
        execution: Layer.succeed(ThreadExecution, execution),
      })

      const request = { id, inputId, text: 'Read the note.' }

      const running = yield* Effect.gen(function* () {
        const client = yield* workspaceClient(url)

        yield* client.SubmitThreadInput(request)

        return yield* watch(url, id).pipe(Stream.runHead, Effect.map(Option.getOrThrow))
      }).pipe(Effect.scoped)

      yield* signal(release)

      yield* execution.working.pipe(
        Stream.filter((working) => !working),
        Stream.runHead,
      )

      const saved = yield* savedEvents(database, id)
      const reconnected = yield* workspaceClient(url)
      const receipt = yield* reconnected.SubmitThreadInput(request)
      const detail = yield* reconnected.GetThread({ id })

      return { running, saved, receipt, detail }
    }),
  )

  expect(result.running.status).toBe('Running')

  expect(resultOf(provider.requestAt(1), 'read')?.outcome).toEqual({
    _tag: 'Completed',
    content: 'Script completed.\nAvailable offline.',
  })

  const answers = result.saved.flatMap((event) =>
    event._tag === 'ItemCompleted' && event.item._tag === 'AssistantText' ? [event.item.text] : [],
  )

  expect(answers).toEqual(['Read it.'])
  expect(result.saved.at(-1)?._tag).toBe('RunEnded')
  expect(result.receipt).toBe(inputId)
  expect(result.detail.status).toBe('Done')
  expect(result.detail.sequence).toBe(result.saved.length)
  expect(provider.requests).toHaveLength(2)
})

test('a late follower keeps the open item text after a later item commits first', async () => {
  const entered = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()

  const provider = scriptedProvider([
    () =>
      Stream.make(
        { _tag: 'TextDelta', itemIndex: 0, text: 'Done ' },
        { _tag: 'TextDelta', itemIndex: 1, text: 'Done' },
        { _tag: 'ItemClosed', itemIndex: 1, item: { _tag: 'AssistantText', text: 'Done' } },
      ).pipe(
        Stream.concat(
          Stream.unwrap(
            signal(entered).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(
                Stream.make(
                  { _tag: 'TextDelta', itemIndex: 0, text: 'later.' },
                  {
                    _tag: 'ItemClosed',
                    itemIndex: 0,
                    item: { _tag: 'AssistantText', text: 'Done later.' },
                  },
                  responseEnded(),
                ),
              ),
            ),
          ),
        ),
      ),
  ])

  const followed = await run(
    Effect.gen(function* () {
      const { id, execution } = yield* fixture(provider)

      yield* Deferred.await(entered)

      const following = yield* execution
        .follow({ id, after: 0, resume: false })
        .pipe(Stream.runCollect, Effect.forkChild({ startImmediately: true }))

      yield* Deferred.succeed(release, undefined)

      return tags(yield* Fiber.join(following))
    }),
  )

  expect(followed).toEqual([
    'InputQueued',
    'InputAccepted',
    'ItemCompleted',
    'Done ',
    'later.',
    'ItemCompleted',
    'ResponseEnded',
    'RunEnded',
  ])
})

test('reports a busy thread to a follower whose resume cannot take the thread lock', async () => {
  const provider = scriptedProvider([() => Stream.make(assistantText('Done.'), responseEnded())])

  const refused = await run(
    Effect.gen(function* () {
      const { id, execution } = yield* fixture(provider)
      const idle = yield* Stream.runCollect(execution.follow({ id, after: 0, resume: false }))

      return yield* execution.authority.withOwnership(id, () =>
        Effect.flip(Stream.runCollect(execution.follow({ id, after: idle.length, resume: true }))),
      )
    }),
  )

  expect(refused.reason).toBe('Busy')
})
