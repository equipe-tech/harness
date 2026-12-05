import { homedir } from 'node:os'
import { join } from 'node:path'

import { BunRuntime, BunServices } from '@effect/platform-bun'
import { liveProviders } from '@harness/thread-runtime/thread-runtime'
import { Config, Console, Effect, FileSystem, Layer, Redacted, Schema } from 'effect'

import { previewWorkspace } from './preview-workspace.ts'
import { serveWorkspace } from './server.ts'
import { threadExecutionLayer } from './thread-execution.ts'
import { localWorkspace } from './workspace.ts'

const program = Effect.gen(function* () {
  const port = yield* Config.schema(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
    'HARNESS_PORT',
  ).pipe(Config.withDefault(9411))

  if (Bun.argv.includes('--demo')) {
    const server = yield* serveWorkspace({ port, workspace: previewWorkspace })

    yield* Console.log(`Harness preview: ${server.url}`)

    return yield* Effect.never
  }

  const database = yield* Config.String('HARNESS_DATABASE').pipe(
    Config.withDefault(join(homedir(), '.harness', 'threads.sqlite')),
  )

  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-web-' })
  const filename = join(directory, 'access-token')
  const token = `${crypto.randomUUID()}${crypto.randomUUID()}`

  yield* fs.writeFileString(filename, token, { mode: 0o600, flag: 'wx' })

  const server = yield* serveWorkspace({
    port,
    token: Redacted.make(token),
    workspace: localWorkspace(database),
    execution: threadExecutionLayer(database, liveProviders).pipe(Layer.provide(BunServices.layer)),
  })

  yield* Console.log(`Harness: ${server.url}\nAccess token file: ${filename}`)

  return yield* Effect.never
})

BunRuntime.runMain(program.pipe(Effect.scoped, Effect.provide(BunServices.layer)))
