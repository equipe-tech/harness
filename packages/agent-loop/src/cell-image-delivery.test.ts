import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { Deferred, Effect, FileSystem, Layer, Stream } from 'effect'

import {
  exec,
  handle,
  loopLayer,
  responseEnded,
  runWithLoop,
  scriptedProvider,
  signal,
  stop,
  testTool,
  thread,
  toolCall,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { AttachmentStore } from './attachment-store.ts'
import { imageBase64, imageUpload } from './attachment.fixture.ts'
import { ThreadStore } from './thread-store.ts'

const run = Effect.gen(function* () {
  const loop = yield* AgentLoop

  yield* loop.submit(thread, 'Show images.', 'Interrupt')

  yield* loop.run(thread)

  return yield* (yield* ThreadStore).read(thread)
})

test('keeps an omitted image visible even with a zero-token printed preview', async () => {
  const provider = scriptedProvider([
    () =>
      Stream.make(
        exec(
          'omit',
          `// @exec: {"max_output_tokens":0}
image("${imageBase64}")`,
        ),
        responseEnded('ToolUse'),
      ),
    stop,
  ])

  await runWithLoop(provider.layer, [], run)

  expect(provider.requestAt(1).messages.at(-1)).toMatchObject({
    _tag: 'ToolResult',
    outcome: {
      _tag: 'Completed',
      content: 'Script completed.\n[Image not sent: cell-image-1.png (could not save image).]',
    },
  })
})

test('persists only new images for a failed wait without making output IDs available to submissions', async () => {
  const release = Deferred.makeUnsafe<void>()

  const provider = scriptedProvider([
    () =>
      Stream.make(
        exec(
          'show',
          `
      image("${imageBase64}");
      yield_control();
      await tools.step({});
      image(new Uint8Array([255,216,255]));
      throw new Error("stopped")
    `,
        ),
        responseEnded('ToolUse'),
      ),
    ({ messages }) =>
      Stream.fromEffect(signal(release)).pipe(
        Stream.drain,
        Stream.concat(
          Stream.make(
            toolCall('wait', 'finish', { cell_id: handle(messages) }),
            responseEnded('ToolUse'),
          ),
        ),
      ),
    stop,
  ])

  const step = testTool('step', {
    lockMode: 'none',
    run: () => Deferred.await(release).pipe(Effect.as(null)),
  })

  const actual = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-cell-images-' })
      const database = join(directory, 'history.sqlite')

      const services = loopLayer(provider.layer, [step], database).pipe(
        Layer.provideMerge(AttachmentStore.sqlite(database)),
      )

      return yield* Effect.gen(function* () {
        const store = yield* AttachmentStore
        const events = yield* run

        const deliveries = events.flatMap((event) =>
          event._tag === 'ToolCallFinished' && event.cellDelivery ? [event] : [],
        )

        const image = deliveries[0]?.cellDelivery?.images?.[0]

        if (!image) {
          return yield* Effect.die('Missing yielded image.')
        }

        const uploaded = yield* store.upload({ ...imageUpload, name: image.name })

        return {
          deliveries,
          bytes: yield* store.read(image),
          input: yield* Effect.result(store.find(image.id)),
          uploaded: yield* store.find(uploaded.id),
        }
      }).pipe(Effect.provide(services))
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds')),
  )

  expect(actual.deliveries).toMatchObject([
    {
      toolCallId: 'show',
      outcome: { _tag: 'Completed' },
      cellDelivery: { status: 'Yielded', images: [{ name: 'cell-image-1.png' }] },
    },
    {
      toolCallId: 'finish',
      outcome: { _tag: 'Failed' },
      cellDelivery: { status: 'Collected', images: [{ name: 'cell-image-2.jpeg' }] },
    },
  ])

  expect(actual.bytes).toEqual(imageUpload.bytes)
  expect(actual.uploaded.name).toBe('cell-image-1.png')
  expect(actual.input).toMatchObject({ _tag: 'Failure', failure: { reason: 'UnknownAttachment' } })
})
