import { Effect, Schema } from 'effect'

import { fileStore } from './chatgpt-auth-process.fixture.ts'
import { authLayer, tokenResponse } from './chatgpt-auth.fixture.ts'
import { ChatGptAuth } from './chatgpt-auth.ts'
import { CredentialLock } from './credential-lock.ts'

const [credentialFile, lockFile] = Schema.decodeUnknownSync(
  Schema.Tuple([Schema.String, Schema.String]),
)(Bun.argv.slice(2))

const delayedRefresh = () =>
  Effect.sync(() => process.stdout.write('refreshing\n')).pipe(
    Effect.andThen(Effect.promise(() => Bun.stdin.text())),
    Effect.map(tokenResponse),
  )

await Effect.runPromise(
  Effect.gen(function* () {
    const auth = yield* ChatGptAuth

    yield* auth.credential

    process.stdout.write('done\n')
  }).pipe(
    Effect.provide(
      authLayer(delayedRefresh, fileStore(credentialFile), 0, CredentialLock.layerFile(lockFile)),
    ),
  ),
)
