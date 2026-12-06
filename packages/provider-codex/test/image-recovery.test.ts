import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { AttachmentStore } from '@harness/agent-loop/attachment-store'
import { estimateContext } from '@harness/agent-loop/history-compaction'
import { ModelProvider, ModelSettings } from '@harness/agent-loop/model-provider'
import { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolOutputSpill } from '@harness/agent-loop/tool-output'
import { ToolRegistry, ToolWorkingDirectory } from '@harness/agent-loop/tool-registry'
import { Effect, FileSystem, Layer } from 'effect'
import type { Schema } from 'effect'

import { imageBase64, imageUpload } from '../../agent-loop/src/attachment.fixture.ts'
import {
  backendLayer,
  execute,
  message,
  request,
  requestJson,
  sse,
  terminal,
} from '../src/provider-codex.fixture.ts'

const withAttachments = <A, E>(
  provider: Layer.Layer<ModelProvider>,
  run: Effect.Effect<A, E, AgentLoop | AttachmentStore | ThreadStore | ModelProvider>,
) =>
  execute(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'codex-image-recovery-' })
      const database = join(directory, 'threads.sqlite')

      const services = AgentLoop.layer.pipe(
        Layer.provide(QuotaLedger.discard),
        Layer.provideMerge([
          provider,
          AttachmentStore.sqlite(database),
          ThreadStore.sqlite(database),
          ToolRegistry.layer([]),
          ToolWorkingDirectory.layer(directory),
          ToolOutputSpill.layer(),
          Layer.succeed(ModelSettings, request),
        ]),
      )

      return yield* run.pipe(Effect.provide(services))
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

test.each([400, 413] as const)(
  'withholds Codex images after HTTP %d and only repeats once',
  async (status) => {
    const requests: Array<Schema.Json> = []
    const repeatRejection = status === 413

    const provider = backendLayer((incoming) =>
      Effect.gen(function* () {
        requests.push(yield* requestJson(incoming))

        if (requests.length === 1 || (repeatRejection && requests.length === 2)) {
          return Response.json(
            { error: { message: 'Invalid image data.' } },
            { status: requests.length === 1 ? status : 400 },
          )
        }

        return sse(message('Done.') + terminal)
      }),
    )

    const observed = await withAttachments(
      provider,
      Effect.gen(function* () {
        const loop = yield* AgentLoop
        const images = yield* AttachmentStore
        const store = yield* ThreadStore
        const { threadId } = request

        const broken = yield* images.upload({
          ...imageUpload,
          name: 'broken.png',
          bytes: imageUpload.bytes.subarray(0, 8),
        })

        yield* loop.submit(threadId, 'Read the first image.', 'Interrupt', undefined, [broken.id])

        const first = yield* loop.run(threadId).pipe(Effect.result)

        if (!repeatRejection) {
          yield* loop.submit(threadId, 'Continue.', 'Interrupt')

          yield* loop.run(threadId)

          const fixed = yield* images.upload(imageUpload)

          yield* loop.submit(threadId, 'Read the fixed image.', 'Interrupt', undefined, [fixed.id])

          yield* loop.run(threadId)
        }

        return { first, events: yield* store.read(threadId) }
      }),
    )

    expect(requests).toHaveLength(repeatRejection ? 2 : 4)
    expect(JSON.stringify(requests[0])).toContain('iVBORw0KGgo=')
    expect(JSON.stringify(requests[1])).toContain('broken.png')
    expect(JSON.stringify(requests.slice(1))).not.toContain('iVBORw0KGgo=')
    expect(JSON.stringify(requests.slice(2)).includes(imageBase64)).toBe(!repeatRejection)
    expect(observed.first._tag).toBe(repeatRejection ? 'Failure' : 'Success')

    expect(observed.events.filter(({ _tag }) => _tag === 'AttachmentsWithheld')).toMatchObject([
      { through: 2 },
    ])

    expect(observed.events.at(-1)).toMatchObject(
      repeatRejection ? { _tag: 'RunPaused', reason: 'ImageRejected' } : { _tag: 'RunEnded' },
    )
  },
)

test('counts repeated image occurrences in both the Codex wire budget and context estimate', async () => {
  const requests: Array<Schema.Json> = []

  const backend = backendLayer((incoming) =>
    Effect.gen(function* () {
      requests.push(yield* requestJson(incoming))

      return sse(message('Done.') + terminal)
    }),
  )

  const provider = Layer.effect(
    ModelProvider,
    Effect.map(ModelProvider, (service) => ({
      ...service,
      models: service.models.map((model) => ({
        ...model,
        imageInput: true,
        imageRequestByteLimit: 136,
      })),
    })),
  ).pipe(Layer.provide(backend))

  const estimated = await withAttachments(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const { models } = yield* ModelProvider
      const images = yield* AttachmentStore
      const store = yield* ThreadStore
      const { threadId } = request

      for (const name of ['old.png', 'new.png', 'latest.png']) {
        const attachment = yield* images.upload({ ...imageUpload, name })

        yield* loop.submit(threadId, name, 'Interrupt', undefined, [attachment.id])

        yield* loop.run(threadId)
      }

      const model = models.find(({ id }) => id === request.model)

      if (!model) {
        return yield* Effect.die('Missing fixture model')
      }

      const events = (yield* store.read(threadId)).filter(({ _tag }) => _tag !== 'ResponseEnded')

      return estimateContext({ ...request, model, events }).tokens
    }),
  )

  const last = JSON.stringify(requests.at(-1))

  expect(last.match(/input_image/g)).toHaveLength(2)
  expect(last).toContain('request image budget reached')
  expect(last).toContain(String.raw`Image not sent: \"old.png`)
  expect(estimated).toBe(3367)
})
