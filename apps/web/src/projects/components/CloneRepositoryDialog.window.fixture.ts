import { Effect, Stream } from 'effect'
import { BrowserHost } from 'effect/ui/html'

import { dialog, repository } from './CloneRepositoryDialog.test-utils.ts'

const rows = Array.from({ length: 32 }, (_, index) => repository('team', `repo${index}`))
const fixture = dialog(() => Stream.never, [], Effect.succeed(rows))

Effect.gen(function* () {
  yield* BrowserHost.mountEffect(fixture, {}, document.body)

  yield* Effect.never
}).pipe(Effect.scoped, Effect.runFork)
