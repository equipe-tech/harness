import { Effect, Stream } from 'effect'
import { BrowserHost } from 'effect/ui/html'

import { dialog, repository } from './CloneRepositoryDialog.test-utils.ts'

const rows = Array.from({ length: 32 }, (_, index) => repository('team', `repo${index}`))

const fixture = dialog(
  () => Stream.never,
  [],
  ({ page }) =>
    Effect.succeed({
      repositories: page === 1 ? rows.slice(0, 30) : rows.slice(30),
      hasMore: page === 1,
      listedAt: 123,
    }),
)

Effect.gen(function* () {
  yield* BrowserHost.mountEffect(fixture, {}, document.body)

  yield* Effect.never
}).pipe(Effect.scoped, Effect.runFork)
