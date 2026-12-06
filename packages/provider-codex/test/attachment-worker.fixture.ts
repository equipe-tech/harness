import { basename, dirname, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { AttachmentStore } from '@harness/agent-loop/attachment-store'
import { ModelProvider, ModelSettings } from '@harness/agent-loop/model-provider'
import { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import { recallEvents } from '@harness/agent-loop/thread-recall'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolOutputSpill } from '@harness/agent-loop/tool-output'
import { ToolRegistry, ToolWorkingDirectory } from '@harness/agent-loop/tool-registry'
import { Effect, FileSystem, Layer, Result, Schema } from 'effect'

import { imageAttachment, imageUpload } from '../../agent-loop/src/attachment.fixture.ts'
import {
  backendLayer,
  execute,
  message,
  request,
  requestJson,
  sse,
  terminal,
} from '../src/provider-codex.fixture.ts'

const [database, stage] = Schema.decodeUnknownSync(
  Schema.Tuple([Schema.String, Schema.Literals(['first', 'resume', 'missing', 'compact'])]),
)(Bun.argv.slice(2))

const model = 'gpt-5.6-luna'
const outgoing: Array<Schema.Json> = []

const backend = backendLayer((input) =>
  Effect.gen(function* () {
    outgoing.push(yield* requestJson(input))

    return sse(
      message(stage === 'first' ? 'Calibration complete. '.repeat(250) : 'Done.') + terminal,
    )
  }),
)

const provider = Layer.effect(
  ModelProvider,
  Effect.map(ModelProvider, (live) => ({
    ...live,
    models: live.models.map((capability) =>
      stage === 'compact' && capability.id === model
        ? { ...capability, contextWindow: 450 }
        : capability,
    ),
  })),
).pipe(Layer.provide(backend))

const services = AgentLoop.layer.pipe(
  Layer.provide(QuotaLedger.discard),
  Layer.provideMerge([
    provider,
    AttachmentStore.sqlite(database).pipe(Layer.provide(BunServices.layer)),
    ThreadStore.sqlite(database),
    ToolRegistry.layer([]),
    ToolWorkingDirectory.layer(dirname(database)),
    ToolOutputSpill.layer().pipe(Layer.provide(BunServices.layer)),
    Layer.succeed(ModelSettings, { ...request, model }),
  ]),
)

const report = await execute(
  Effect.gen(function* () {
    const loop = yield* AgentLoop
    const store = yield* ThreadStore
    const images = yield* AttachmentStore
    const fs = yield* FileSystem.FileSystem
    const { threadId } = request

    if (stage === 'missing') {
      yield* fs.remove(
        join(dirname(database), `${basename(database)}.attachments`, imageAttachment.sha256),
      )
    }

    if (stage === 'compact') {
      yield* images.upload(imageUpload)
    }

    if (stage === 'first') {
      const attachment = yield* images.upload(imageUpload)

      yield* loop.submit(threadId, 'Read the calibration image.', 'Interrupt', undefined, [
        attachment.id,
      ])
    } else {
      yield* loop.submit(threadId, 'Continue.', 'Interrupt')
    }

    const result = yield* loop.run(threadId).pipe(Effect.result)
    const history = yield* store.read(threadId)
    const summary = history.findLast((event) => event._tag === 'HistoryCompacted')?.summary ?? null
    const recalled = recallEvents(history, { query: 'calibration.png' })

    return {
      outgoing,
      reason:
        Result.isFailure(result) && result.failure._tag === 'ProviderError'
          ? result.failure.reason
          : null,
      summary,
      recall: Result.isSuccess(recalled) ? recalled.success : null,
    }
  }).pipe(Effect.provide([services, BunServices.layer])),
)

process.stdout.write(JSON.stringify(report))
