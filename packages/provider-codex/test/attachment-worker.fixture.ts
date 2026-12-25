import { basename, dirname, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { AttachmentStore } from '@harness/agent-loop/attachment-store'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import { recallEvents } from '@harness/agent-loop/thread-recall'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { Effect, FileSystem, Layer, Result, Schema } from 'effect'

import { agentLoopLayer } from '../../agent-loop/src/agent-loop.fixture.ts'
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

const model = 'gpt-6-luna'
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

const services = agentLoopLayer({
  provider,
  settings: { ...request, model },
  store: database,
  directories: dirname(database),
}).pipe(Layer.provideMerge(AttachmentStore.sqlite(database).pipe(Layer.provide(BunServices.layer))))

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
