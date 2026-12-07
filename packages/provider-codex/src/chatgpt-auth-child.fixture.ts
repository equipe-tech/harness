import { BunFileSystem } from '@effect/platform-bun'
import { Effect, Layer, Schema } from 'effect'

import { fileStore } from './chatgpt-auth-process.fixture.ts'
import { authLayer, tokenResponse, unexpected } from './chatgpt-auth.fixture.ts'
import { ChatGptAuth } from './chatgpt-auth.ts'
import { CredentialLock } from './credential-lock.ts'

const [command, credentialFile, lockFile] = Schema.decodeUnknownSync(
  Schema.Tuple([Schema.Literals(['refresh', 'sign-out']), Schema.String, Schema.String]),
)(Bun.argv.slice(2))

const delayedRefresh = () =>
  Effect.sync(() => process.stdout.write('refreshing\n')).pipe(
    Effect.andThen(Effect.promise(() => Bun.stdin.text())),
    Effect.map(tokenResponse),
  )

await Effect.runPromise(
  Effect.gen(function* () {
    const auth = yield* ChatGptAuth

    yield* command === 'refresh' ? auth.credential : auth.signOut()

    process.stdout.write('done\n')
  }).pipe(
    Effect.provide(
      authLayer(
        command === 'refresh' ? delayedRefresh : unexpected,
        fileStore(credentialFile),
        0,
        CredentialLock.layerFile(lockFile).pipe(Layer.provide(BunFileSystem.layer)),
      ),
    ),
  ),
)
