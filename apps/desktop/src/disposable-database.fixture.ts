import { join } from 'node:path'

import { ConfigProvider, Effect, FileSystem } from 'effect'

export const disposableDatabase = ConfigProvider.layer(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    return ConfigProvider.fromEnvRecord({
      HARNESS_DATABASE: join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite'),
      HARNESS_PORT: '0',
    })
  }),
)
